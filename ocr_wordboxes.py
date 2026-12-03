"""
Word boxes for search-hit highlighting on scanned PDF pages (Tesseract).

Shared by gemini_ocr_pipeline.py (pre-run pass) and ocr_search_bp.py (lazy fallback + highlight
endpoint), so the Tesseract call, the storage format and the matching rules exist in ONE place.

Division of labour: the Gemini text decides whether a page matches a search; Tesseract only says
WHERE the matched words sit on the page. Tesseract text is never used for search.

Storage (slim layout): one row per page in word_boxes. `words` is a zlib-compressed BLOB holding five
parallel columns, one entry per word in Tesseract reading order:
    [raw_words, x0, y0_delta, width, height]
Only the raw word is stored (the normalized form is recomputed on load with the CURRENT normalizer, so a
normalizer change never leaves stale boxes), no confidence / block / paragraph / line numbers, and tokens
that normalize to nothing (punctuation, OCR junk) are dropped. Coordinates are integers 0..SCALE (1000) =
fraction of the rendered page width/height (x from the left, y from the top), so any viewer zoom or
render DPI can reuse them. In memory a page is a list of [norm, x0, y0, x1, y1].
Rows written by the older layout (plain JSON text, scale 10000) are converted automatically by
ensure_schema().

Python 3.8 compatible (Windows 7).
"""
import csv
import difflib
import io
import json
import os
import re
import shutil
import sqlite3
import subprocess
import threading
import zlib
from datetime import datetime

SCALE = 1000          # coordinate resolution (1000 steps is far finer than a highlight needs)
_OLD_SCALE = 10000    # scale of rows written by the previous layout

WORD_BOXES_SQL = """
CREATE TABLE IF NOT EXISTS word_boxes(
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  pdf_page INTEGER NOT NULL,
  engine TEXT, lang TEXT, dpi INTEGER, psm INTEGER,
  img_w INTEGER, img_h INTEGER,
  word_count INTEGER, mean_conf REAL,
  words BLOB NOT NULL,
  created_at TEXT,
  PRIMARY KEY(book_id, pdf_page));
"""

_WIN_CANDIDATES = (r'C:\Program Files\Tesseract-OCR\tesseract.exe',
                   r'C:\Program Files (x86)\Tesseract-OCR\tesseract.exe')
_NO_WINDOW = getattr(subprocess, 'CREATE_NO_WINDOW', 0)


def ensure_schema(conn):
    conn.executescript(WORD_BOXES_SQL)
    _migrate_old_rows(conn)


def _pack(words):
    """[[raw,x0,y0,x1,y1], ...] -> compressed bytes (columnar + deltas, which zlib likes)."""
    raws = [w[0] for w in words]
    x0 = [w[1] for w in words]
    y0, wd, ht, prev = [], [], [], 0
    for w in words:
        y0.append(w[2] - prev)
        prev = w[2]
        wd.append(w[3] - w[1])
        ht.append(w[4] - w[2])
    return zlib.compress(json.dumps([raws, x0, y0, wd, ht], ensure_ascii=False,
                                    separators=(',', ':')).encode('utf-8'), 9)


def _unpack(blob):
    """Inverse of _pack -> [[raw,x0,y0,x1,y1], ...]."""
    raws, x0, y0, wd, ht = json.loads(zlib.decompress(bytes(blob)).decode('utf-8'))
    out, y = [], 0
    for i, raw in enumerate(raws):
        y += y0[i]
        out.append([raw, x0[i], y, x0[i] + wd[i], y + ht[i]])
    return out


def _from_old(txt):
    """Old JSON row [raw,norm,conf,block,par,line,x0,y0,x1,y1] (scale 10000) -> [[raw,x0,y0,x1,y1], ...]."""
    out = []
    for wd in json.loads(txt):
        if len(wd) < 10 or not wd[1]:
            continue                                   # malformed entry, or junk token with no letters
        out.append([wd[0]] + [min(SCALE, max(0, int(round(v * SCALE / float(_OLD_SCALE))))) for v in wd[6:10]])
    return out


def _migrate_old_rows(conn):
    """Converts rows stored by the previous layout (TEXT JSON) to the slim compressed layout."""
    try:
        if not conn.execute("SELECT 1 FROM word_boxes WHERE typeof(words)='text' LIMIT 1").fetchone():
            return
    except sqlite3.OperationalError:
        return
    while True:
        rows = conn.execute("SELECT book_id, pdf_page, words FROM word_boxes WHERE typeof(words)='text' "
                            "LIMIT 200").fetchall()
        if not rows:
            break
        for r in rows:
            try:
                new = _from_old(r[2])
            except (ValueError, TypeError):
                new = []
            conn.execute("UPDATE word_boxes SET words=?, word_count=? WHERE book_id=? AND pdf_page=?",
                         (sqlite3.Binary(_pack(new)), len(new), r[0], r[1]))
        conn.commit()


# ────────────────────────────────────────────────────────────────────────────
# Tesseract executable
# ────────────────────────────────────────────────────────────────────────────
def find_tesseract(configured=''):
    """Configured path (file or folder) > PATH > the usual Windows install folders. None if absent."""
    c = (configured or '').strip().strip('"')
    if c:
        if os.path.isdir(c):
            c = os.path.join(c, 'tesseract.exe' if os.name == 'nt' else 'tesseract')
        return c if os.path.isfile(c) else None
    exe = shutil.which('tesseract')
    if exe:
        return exe
    for cand in _WIN_CANDIDATES:
        if os.path.isfile(cand):
            return cand
    return None


_version_cache = {}


def tesseract_version(exe):
    if exe in _version_cache:
        return _version_cache[exe]
    try:
        r = subprocess.run([exe, '--version'], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                           timeout=30, creationflags=_NO_WINDOW)
        first = (r.stdout + r.stderr).decode('utf-8', 'replace').strip().splitlines()[0]
        ver = first.replace('tesseract', '').strip() or 'unknown'
    except Exception:
        ver = 'unknown'
    _version_cache[exe] = ver
    return ver


# ────────────────────────────────────────────────────────────────────────────
# OCR one page
# ────────────────────────────────────────────────────────────────────────────
def ocr_png(png_bytes, img_w, img_h, exe, lang='ara', psm=3, tessdata_dir=None, timeout=300):
    """Runs Tesseract on a PNG (fed through stdin, no temp files). Returns (words, mean_conf), words being
    [[raw, x0, y0, x1, y1], ...] on the 0..SCALE grid. Raises RuntimeError with Tesseract's message on failure."""
    cmd = [exe, 'stdin', 'stdout', '-l', lang, '--psm', str(psm)]
    if tessdata_dir:
        cmd += ['--tessdata-dir', tessdata_dir]
    cmd.append('tsv')
    r = subprocess.run(cmd, input=png_bytes, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                       timeout=timeout, creationflags=_NO_WINDOW)
    if r.returncode != 0:
        raise RuntimeError('tesseract exit %s: %s' % (hex(r.returncode & 0xFFFFFFFF),
                                                       r.stderr.decode('utf-8', 'replace')[:300]))
    words, confs = [], []
    rows = csv.reader(io.StringIO(r.stdout.decode('utf-8', 'replace')), delimiter='\t',
                      quoting=csv.QUOTE_NONE)
    for row in rows:
        if len(row) < 12 or row[0] != '5' or not row[11].strip():
            continue
        try:
            left, top, w, h = int(row[6]), int(row[7]), int(row[8]), int(row[9])
            conf = float(row[10])
        except ValueError:
            continue
        x0 = min(SCALE, max(0, int(round(left * SCALE / img_w))))
        y0 = min(SCALE, max(0, int(round(top * SCALE / img_h))))
        x1 = min(SCALE, max(0, int(round((left + w) * SCALE / img_w))))
        y1 = min(SCALE, max(0, int(round((top + h) * SCALE / img_h))))
        words.append([row[11].strip(), x0, y0, x1, y1])
        confs.append(conf)
    mean = round(sum(confs) / len(confs), 1) if confs else None
    return words, mean


def render_page_png(fitz, doc, pdf_page, dpi):
    """Grayscale render (the colour render at high DPI was the likely cause of the early crash)."""
    pix = doc[pdf_page - 1].get_pixmap(dpi=dpi, colorspace=fitz.csGRAY)
    return pix.tobytes('png'), pix.width, pix.height


def ocr_pdf_page(pdf_path, pdf_page, dpi, exe, lang, psm=3, tessdata_dir=None, _doc_cache={}):
    """Renders + OCRs one page. Opens the PDF once per process (cached), so it is cheap to call
    repeatedly from a process pool."""
    try:
        import pymupdf as fitz
    except ImportError:
        import fitz
    doc = _doc_cache.get(pdf_path)
    if doc is None:
        _doc_cache.clear()
        doc = fitz.open(pdf_path)
        _doc_cache[pdf_path] = doc
    png, w, h = render_page_png(fitz, doc, pdf_page, dpi)
    words, mean = ocr_png(png, w, h, exe, lang, psm, tessdata_dir)
    return words, mean, w, h


def pool_task(args):
    """Top-level (picklable) entry for ProcessPoolExecutor. Never raises: returns
    (pdf_page, words, mean, w, h, error)."""
    pdf_path, pdf_page, dpi, exe, lang, psm, tessdata_dir = args
    try:
        words, mean, w, h = ocr_pdf_page(pdf_path, pdf_page, dpi, exe, lang, psm, tessdata_dir)
        return pdf_page, words, mean, w, h, None
    except Exception as e:
        return pdf_page, None, None, None, None, '%s: %s' % (type(e).__name__, e)


# ────────────────────────────────────────────────────────────────────────────
# Normalization + storage
# ────────────────────────────────────────────────────────────────────────────
_NON_WORD = re.compile(r'[\W_]+', re.UNICODE)


def norm_word(s, normalize):
    """The search normalizer, then any remaining punctuation removed (Tesseract keeps it attached
    to words, and it often misreads it)."""
    return _NON_WORD.sub('', normalize(s or ''))


def save_page(conn, book_id, pdf_page, words, mean, img_w, img_h, normalize,
              engine, lang, dpi, psm):
    """Stores one page (slim layout). words = [[raw,x0,y0,x1,y1], ...] from ocr_png.
    Returns the page as the matcher wants it: [[norm,x0,y0,x1,y1], ...] (junk tokens already removed)."""
    kept, mem = [], []
    for wd in words:
        n = norm_word(wd[0], normalize)
        if not n:
            continue
        kept.append(wd)
        mem.append([n, wd[1], wd[2], wd[3], wd[4]])
    conn.execute(
        "INSERT OR REPLACE INTO word_boxes(book_id,pdf_page,engine,lang,dpi,psm,img_w,img_h,"
        "word_count,mean_conf,words,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
        (book_id, pdf_page, engine, lang, dpi, psm, img_w, img_h, len(kept), mean,
         sqlite3.Binary(_pack(kept)), datetime.now().isoformat(timespec='seconds')))
    return mem


def load_page(conn, book_id, pdf_page, normalize):
    """-> [[norm, x0, y0, x1, y1], ...] (normalized with the current normalizer), or None if the page has
    no stored boxes."""
    r = conn.execute("SELECT words FROM word_boxes WHERE book_id=? AND pdf_page=?",
                     (book_id, pdf_page)).fetchone()
    if not r:
        return None
    try:
        raw = _from_old(r[0]) if isinstance(r[0], str) else _unpack(r[0])
    except (ValueError, TypeError, zlib.error):
        return None
    return [[norm_word(w[0], normalize)] + w[1:5] for w in raw]


# ────────────────────────────────────────────────────────────────────────────
# Matching (mirrors the main app's on-page highlighting: any query word is highlighted wherever
# it occurs, letter variants/diacritics ignored; an exact "phrase" highlights only the words in
# sequence). Tolerant of OCR errors and of attached Arabic prefixes/suffixes.
# ────────────────────────────────────────────────────────────────────────────
_PROCLITICS = ('وال', 'فال', 'بال', 'كال', 'ولل', 'لل', 'ال', 'و', 'ف', 'ب', 'ل', 'ك')


def _strip_proclitic(w):
    for p in _PROCLITICS:
        if w.startswith(p) and len(w) - len(p) >= 2:
            return w[len(p):]
    return w


def word_matches(q, w, prefix=False):
    """q: normalized query word; w: normalized OCR word."""
    if not q or not w:
        return False
    if w == q:
        return True
    core = _strip_proclitic(w)
    if core == q:
        return True
    if prefix and (w.startswith(q) or core.startswith(q)):
        return True
    # attached letters (e.g. وقال / قالها): the query sits inside a slightly longer word
    if len(q) >= 2 and q in w and len(w) - len(q) <= 3:
        return True
    # OCR misreads: fuzzy, only for words long enough to be meaningful
    if len(q) >= 4 and len(core) >= 3:
        ratio = max(difflib.SequenceMatcher(None, q, core).ratio(),
                    difflib.SequenceMatcher(None, q, w).ratio())
        if ratio >= 0.8:
            return True
    return False


def match_boxes(words, query_words, exact=False, prefix_last=True):
    """words = [[norm,x0,y0,x1,y1], ...]. Returns the matched boxes as [[x0,y0,x1,y1], ...] (0..SCALE),
    in reading order."""
    q = [x for x in query_words if x]
    if not words or not q:
        return []
    if not exact:
        out = []
        last = len(q) - 1
        for wd in words:
            n = wd[0] or ''
            if any(word_matches(qw, n, prefix=(prefix_last and i == last)) for i, qw in enumerate(q)):
                out.append(wd[1:5])
        return out
    # exact phrase: consecutive OCR words matching consecutive query words; a lone junk token
    # (1 letter or punctuation-only, a common OCR artefact) may sit between two words
    out, hit = [], set()
    n = len(words)
    for i in range(n):
        j, k, picked = i, 0, []
        while k < len(q) and j < n:
            wn = words[j][0] or ''
            if word_matches(q[k], wn):
                picked.append(j)
                k += 1
                j += 1
            elif picked and len(wn) <= 1:
                j += 1
            else:
                break
        if k == len(q):
            hit.update(picked)
    for idx in sorted(hit):
        out.append(words[idx][1:5])
    return out


def query_words(query, normalize):
    """Same query handling as the search endpoint: surrounding "quotes" = exact phrase."""
    q = (query or '').strip()
    exact = len(q) >= 2 and q[0] == '"' and q[-1] == '"'
    if exact:
        q = q[1:-1].strip()
    words = [norm_word(w, normalize) for w in normalize(q).split()]
    return [w for w in words if w], exact


# One lazy OCR at a time per page, and a cap on simultaneous Tesseract runs on the server.
_page_locks = {}
_page_locks_guard = threading.Lock()
server_semaphore = threading.BoundedSemaphore(1)


def page_lock(book_id, pdf_page):
    with _page_locks_guard:
        return _page_locks.setdefault((book_id, pdf_page), threading.Lock())
