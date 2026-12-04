"""
OCR library search blueprint -- standalone; it never imports or modifies app.py.

Searches the SQLite database produced by gemini_ocr_pipeline.py (keyword / semantic / hybrid). It only
READS the data: pages, vectors and word boxes are all written by the pipeline (OCR, Tesseract pass and the
Embeddings step all live there), apart from the on-demand Tesseract fallback for pages with no stored boxes.
Settings are READ from the main app's config.ini (the Gemini key used to embed the search QUERY) plus an
optional ocr_search_config.json placed next to this file:
    {"db_path": "ocr_library.db", "pdf_dirs": ["D:/books"], "id_base": 1000000, "query_key": "", "embed_model": "",
     "tesseract_path": "", "tessdata_dir": "", "tesseract_lang": "ara", "tesseract_dpi": 200,
     "tesseract_psm": 3, "lazy_tesseract": true,
     "binary_prefilter_enabled": true, "binary_prefilter_candidates": 1000}
The query is embedded with the model recorded in the database (set by the pipeline); "embed_model" is only
the fallback when the database does not say.

Reader bridge (Step 2): /api/ocr/library, /api/ocr/books/<ocr_id>/{structure,pdf_meta,pdf_range,pdf_link,
page/<n>/text} and /api/ocr/bridge/status. <ocr_id> = id_base + books.id (see to_ocr_id/from_ocr_id); id_base must
be larger than any book id of the main library. The only write the bridge makes to the OCR database is
books.file_path on a relink.

Register in app.py (two lines, already added to app.py's blueprint block):
    from ocr_search_bp import ocr_search_bp
    app.register_blueprint(ocr_search_bp)

Ask (Step 6): ask_retrieve() / ask_pages() give the main app's /api/ask the raw pages (with their neighbouring
pages) for a question; the main app builds the prompt passages, {{Rn}} tags and citations from them.

Standalone test runner:  python ocr_search_bp.py            -> http://127.0.0.1:5055
Embedding the pages (and shrinking an existing DB) moved to the pipeline:
    python gemini_ocr_pipeline.py --embed [--rebuild]      /      --slim [file.db]
Vectors: vec_pages (sqlite-vec float32 index) is the ONLY copy -- exact search and the re-rank step read from
it -- plus vec_pages_bin (1-bit index used to shortlist, same two-stage search as the main app).

Highlighting: word_boxes (Tesseract word positions, written by the pipeline's Tesseract pass) are used by
/api/ocr/highlight to locate the search words on the scanned page. A page without stored boxes is OCR'd
on demand (lazy fallback) and the result is stored, so it is OCR'd only once.
"""
import configparser
import html as html_module
import json
import os
import re
import sqlite3
import sys
import threading
import time
from pathlib import Path

import requests
from flask import Blueprint, jsonify, request

import ocr_wordboxes as owb

try:
    import sqlite_vec
    VEC_OK = True
except ImportError:                                   # pip install sqlite-vec
    sqlite_vec, VEC_OK = None, False

ocr_search_bp = Blueprint('ocr_search_bp', __name__)
BASE_DIR = Path(__file__).resolve().parent


# ════════════════════════════════════════════════════════
#  Configuration (read-only)
# ════════════════════════════════════════════════════════
_cfg_cache = {}


def _to_int(v, d):
    try:
        return int(str(v).strip())
    except (TypeError, ValueError):
        return d


def _to_bool(v, d):
    if v is None or v == '':
        return d
    if isinstance(v, bool):
        return v
    return str(v).strip().lower() in ('1', 'true', 'yes', 'on')


def cfg():
    if _cfg_cache:
        return _cfg_cache
    ini = configparser.ConfigParser()
    ini_path = BASE_DIR / 'config.ini'
    try:
        ini_found = bool(ini.read(ini_path, encoding='utf-8-sig'))
    except configparser.Error as e:                     # malformed file: report it instead of crashing
        ini_found = False
        _cfg_cache['ini_error'] = str(e)

    def g(k, d=''):
        return ini.get('settings', k, fallback=d).strip()
    extra = {}
    try:
        with open(BASE_DIR / 'ocr_search_config.json', encoding='utf-8') as f:
            extra = json.load(f)
    except (OSError, ValueError):
        pass
    keys = [k.strip() for k in g('gemini_api_keys').split(',') if k.strip()]
    if not keys and g('gemini_api_key'):
        keys = [g('gemini_api_key')]
    keys = extra.get('api_keys') or keys
    if not keys and os.environ.get('GEMINI_API_KEY', '').strip():
        keys = [os.environ['GEMINI_API_KEY'].strip()]
    _cfg_cache.update(
        db_path=str((BASE_DIR / extra.get('db_path', 'ocr_library.db')).resolve()),
        model=extra.get('embed_model') or g('gemini_embedding_model', 'gemini-embedding-2'),
        keys=keys,
        query_key=extra.get('query_key') or g('gemini_api_key_ask') or (keys[0] if keys else ''),
        pdf_dirs=[os.path.expanduser(str(d)) for d in (extra.get('pdf_dirs') or []) if str(d).strip()],
        id_base=max(_to_int(extra.get('id_base'), 1000000), 1),
        timeout=_to_int(g('api_timeout'), 120),
        tess_path=extra.get('tesseract_path') or '',
        tess_data=extra.get('tessdata_dir') or None,
        tess_lang=extra.get('tesseract_lang') or 'ara',
        tess_dpi=min(max(_to_int(extra.get('tesseract_dpi'), 200), 72), 400),
        tess_psm=_to_int(extra.get('tesseract_psm'), 3),
        lazy_tess=_to_bool(extra.get('lazy_tesseract'), True),
        bin_enabled=_to_bool(extra.get('binary_prefilter_enabled'), True),
        bin_candidates=max(_to_int(extra.get('binary_prefilter_candidates'), 1000), 10),
        ini_path=str(ini_path), ini_found=ini_found, ini_sections=ini.sections(),
    )
    return _cfg_cache


# ════════════════════════════════════════════════════════
#  Text helpers  (normalize() == gemini_ocr_pipeline.normalize == app.normalize_arabic + extras)
# ════════════════════════════════════════════════════════
_DIGIT_MAP = {**{0x0660 + i: 0x30 + i for i in range(10)}, **{0x06F0 + i: 0x30 + i for i in range(10)}}


def normalize(s):
    if not s:
        return ""
    s = str(s).translate(_DIGIT_MAP)
    s = re.sub("[\u064B-\u065F\u0670\u0640]", "", s)
    s = re.sub("[\u0622\u0623\u0625]", "\u0627", s)
    s = s.replace("\u0649", "\u064A")
    s = re.sub("[\u200B-\u200F\u202A-\u202E\uFEFF]", "", s)
    s = re.sub("[:\\.،؛؟!()\\[\\]«»]", "", s)
    s = re.sub("[\u0610-\u061A\u06D6-\u06ED]", "", s)
    return re.sub(r"\s+", " ", s).strip()


# diacritic/letter-variant tolerant highlighting (same behaviour as the main app's)
_TASHKEEL_CLASS = r'[\u064B-\u065F\u0670\u0640]*'


def _char_class(ch):
    if ch == 'ا':
        return '[اأإآ]'
    if ch == 'ي':
        return '[يى]'
    if ch in '0123456789':
        n = int(ch)
        return '[%d%s%s]' % (n, chr(0x0660 + n), chr(0x06F0 + n))
    return re.escape(ch)


def _word_re(word):
    return _TASHKEEL_CLASS.join(_char_class(c) for c in word)


def highlight_regex(words, phrase=False):
    pats = [_word_re(w) for w in words if w]
    if not pats:
        return None
    try:
        if phrase:
            return re.compile(r'\s+'.join(pats))
        return re.compile('(?:' + '|'.join(pats) + ')')
    except re.error:
        return None


def snippet_html(text, regex, window=90, max_len=220):
    text = text or ''
    if not text:
        return ''
    m = regex.search(text) if regex else None
    if not m:
        return html_module.escape(text[:max_len]) + ('…' if len(text) > max_len else '')
    start, end = max(0, m.start() - window), min(len(text), m.end() + window)
    chunk, out, pos = text[start:end], [], 0
    for mm in regex.finditer(chunk):
        out.append(html_module.escape(chunk[pos:mm.start()]))
        out.append('<mark>' + html_module.escape(mm.group()) + '</mark>')
        pos = mm.end()
    out.append(html_module.escape(chunk[pos:]))
    return ('…' if start > 0 else '') + ''.join(out) + ('…' if end < len(text) else '')


# ════════════════════════════════════════════════════════
#  Database
# ════════════════════════════════════════════════════════
def connect(vec=False):
    conn = sqlite3.connect(cfg()['db_path'], timeout=30)
    conn.row_factory = sqlite3.Row
    if vec:
        if not VEC_OK:
            raise sqlite3.OperationalError('sqlite-vec is not installed')
        conn.enable_load_extension(True)
        sqlite_vec.load(conn)
        conn.enable_load_extension(False)
    return conn


def ensure_schema(conn):
    conn.executescript("""
        CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
    """)
    owb.ensure_schema(conn)


def _meta(conn, key):
    r = conn.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
    return r[0] if r else None


def resolve_pdf(file_path, file_name):
    """Stored path if it exists; otherwise look for the file in each configured pdf_dir, by books.file_name and
    by the last component of the stored path (a Windows path recorded on another drive/machine)."""
    if file_path and os.path.isfile(file_path):
        return file_path
    names = []
    for n in (file_name, re.split(r'[\\/]', file_path)[-1] if file_path else ''):
        n = (n or '').strip()
        if n and n not in names:
            names.append(n)
    for d in cfg()['pdf_dirs']:
        for n in names:
            p = os.path.join(d, n)
            if os.path.isfile(p):
                return p
    return None


# ════════════════════════════════════════════════════════
#  Query embedding (Gemini batchEmbedContents). Page embedding is done by gemini_ocr_pipeline.
# ════════════════════════════════════════════════════════
def embed_batch(texts, key, model):
    """-> (vectors, kind, detail); kind is None | 'quota' | 'auth' | 'rejected' | 'transient'."""
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:batchEmbedContents"
    body = {"requests": [{"model": f"models/{model}", "content": {"parts": [{"text": t}]}} for t in texts]}
    try:
        r = requests.post(url, json=body, timeout=cfg()['timeout'],
                          headers={'x-goog-api-key': key, 'Content-Type': 'application/json'})
    except requests.RequestException as e:
        return None, 'transient', str(e)
    if r.status_code == 200:
        vecs = [e['values'] for e in r.json().get('embeddings', [])]
        if len(vecs) != len(texts):
            return None, 'transient', 'embedding count mismatch'
        return vecs, None, ''
    kind = {429: 'quota', 401: 'auth', 403: 'auth', 400: 'rejected'}.get(r.status_code, 'transient')
    return None, kind, f"HTTP {r.status_code}: {r.text[:200]}"


def embed_query(text, model=None):
    c = cfg()
    if not c['query_key']:
        return None
    for _ in range(2):
        vecs, kind, _d = embed_batch([text], c['query_key'], model or c['model'])
        if vecs:
            return vecs[0]
        if kind in ('quota', 'auth', 'rejected'):
            break
        time.sleep(1)
    return None


# ════════════════════════════════════════════════════════
#  Search
# ════════════════════════════════════════════════════════
def _scope_sql(scope):
    return (f" AND p.book_id IN ({','.join('?' * len(scope))})", list(scope)) if scope else ('', [])


def _fts_expr(words, exact):
    if exact:
        return '"%s"' % ' '.join(words).replace('"', '""')
    return ' '.join('"%s"%s' % (w.replace('"', '""'), '*' if i == len(words) - 1 else '')
                    for i, w in enumerate(words))


def keyword_ids(conn, words, exact, scope, limit):
    extra, params = _scope_sql(scope)
    try:
        rows = conn.execute(
            "SELECT pages_fts.rowid FROM pages_fts JOIN pages p ON p.id = pages_fts.rowid "
            f"WHERE pages_fts MATCH ?{extra} ORDER BY pages_fts.rank LIMIT ?",
            [_fts_expr(words, exact)] + params + [limit]).fetchall()
    except sqlite3.OperationalError:
        return []
    return [r[0] for r in rows]


def _trigrams(s):
    return {s[i:i + 3] for i in range(len(s) - 2)}


def fuzzy_ids(conn, qnorm, scope, limit, min_overlap=0.6):
    """OCR-error tolerant: pages sharing most of the query's character trigrams."""
    qset = _trigrams(qnorm)
    if len(qset) < 2:
        return []
    expr = ' OR '.join('"%s"' % t.replace('"', '""') for t in list(qset)[:40])
    extra, params = _scope_sql(scope)
    try:
        rows = conn.execute(
            "SELECT pages_tri.rowid, p.text_norm FROM pages_tri JOIN pages p ON p.id = pages_tri.rowid "
            f"WHERE pages_tri MATCH ?{extra} ORDER BY pages_tri.rank LIMIT 200", [expr] + params).fetchall()
    except sqlite3.OperationalError:
        return []
    scored = []
    for pid, text in rows:
        ov = len(qset & _trigrams(text or '')) / len(qset)
        if ov >= min_overlap:
            scored.append((ov, pid))
    scored.sort(reverse=True)
    return [pid for _ov, pid in scored[:limit]]


def _knn_exact(conn, blob, scope, k):
    if scope:
        ph = ','.join('?' * len(scope))
        rows = conn.execute(f"SELECT rowid, distance FROM vec_pages WHERE embedding MATCH ? AND k = ? "
                            f"AND book_id IN ({ph}) ORDER BY distance", [blob, k] + list(scope)).fetchall()
    else:
        rows = conn.execute("SELECT rowid, distance FROM vec_pages WHERE embedding MATCH ? AND k = ? "
                            "ORDER BY distance", (blob, k)).fetchall()
    return sorted(((r[0], r[1]) for r in rows), key=lambda r: r[1])[:k]


def _knn_binary(conn, blob, scope, k):
    """Two-stage (mirrors app.py _vec_knn_binary): 1-bit shortlist, then exact cosine re-rank of the
    shortlist with the float vectors. Raises sqlite3.OperationalError if the binary index is unusable."""
    n = max(cfg()['bin_candidates'], k)
    if scope:
        ph = ','.join('?' * len(scope))
        cand = conn.execute(f"SELECT rowid, distance FROM vec_pages_bin WHERE embedding MATCH vec_quantize_binary(?) "
                            f"AND k = ? AND book_id IN ({ph}) ORDER BY distance", [blob, n] + list(scope)).fetchall()
    else:
        cand = conn.execute("SELECT rowid, distance FROM vec_pages_bin WHERE embedding MATCH vec_quantize_binary(?) "
                            "AND k = ? ORDER BY distance", (blob, n)).fetchall()
    cand = sorted(cand, key=lambda r: r[1])[:n]
    ids = [r[0] for r in cand]
    if not ids:
        raise sqlite3.OperationalError('vec_pages_bin returned no candidates')
    scored = []
    for i in range(0, len(ids), 500):
        chunk = ids[i:i + 500]
        ph = ','.join('?' * len(chunk))
        scored.extend(conn.execute(f"SELECT rowid, vec_distance_cosine(embedding, ?) FROM vec_pages "
                                   f"WHERE rowid IN ({ph})", [blob] + chunk).fetchall())
    return sorted(((r[0], r[1]) for r in scored), key=lambda r: r[1])[:k]


def _index_dim(conn):
    """Vector dimension of the page index: meta.embed_dim, else read from the vec_pages DDL. None if unknown."""
    d = _to_int(_meta(conn, 'embed_dim'), None)
    if d:
        return d
    try:
        r = conn.execute("SELECT sql FROM sqlite_master WHERE name='vec_pages'").fetchone()
    except sqlite3.Error:
        return None
    m = re.search(r'float\[(\d+)\]', (r[0] if r else '') or '', re.I)
    return int(m.group(1)) if m else None


def semantic_signature():
    """Which embedding space the page index lives in, so the main app can tell whether ONE query embedding
    serves both databases. -> {'model', 'dim' (int|None), 'ready' (bool), 'reason' (None | why not ready)}.
    Needs no API key: only reads the index's own metadata."""
    out = {'model': cfg()['model'], 'dim': None, 'ready': False, 'reason': None}
    if not VEC_OK:
        out['reason'] = 'sqlite_vec_missing'
        return out
    if not os.path.isfile(cfg()['db_path']):
        out['reason'] = 'ocr_unavailable'
        return out
    conn = None
    try:
        conn = connect(vec=True)
        try:
            conn.execute("SELECT 1 FROM vec_pages LIMIT 1")
        except sqlite3.OperationalError:
            out['reason'] = 'no_embeddings_yet'
            return out
        out['model'] = _meta(conn, 'embed_model') or out['model']
        out['dim'] = _index_dim(conn)
        out['ready'] = True
    except sqlite3.Error:
        out['reason'] = 'ocr_unavailable'
    finally:
        if conn is not None:
            conn.close()
    return out


def semantic_ids(conn, query, scope, k, qvec=None):
    """-> (ids nearest-first, reason). reason is None on success.
    qvec: an already-computed query embedding (the main app passes one when both databases share the same
    model and dimension, so the query is embedded once); None = embed it here with the index's own model."""
    if not VEC_OK:
        return None, 'sqlite_vec_missing'
    if not qvec and not cfg()['query_key']:
        return None, 'no_embedding_key'
    try:
        conn.execute("SELECT 1 FROM vec_pages LIMIT 1")
    except sqlite3.OperationalError:
        return None, 'no_embeddings_yet'
    qv = qvec or embed_query(query, _meta(conn, 'embed_model'))   # the model the index was built with
    if not qv:
        return None, 'embedding_failed'
    dim = _index_dim(conn)
    if dim and len(qv) != dim:
        return None, 'dim_mismatch'
    blob = sqlite_vec.serialize_float32(qv)
    rows = None
    if cfg()['bin_enabled']:
        try:
            rows = _knn_binary(conn, blob, scope, k)
        except sqlite3.OperationalError:
            rows = None                                 # binary index missing/empty: exact search below
    if rows is None:
        try:
            rows = _knn_exact(conn, blob, scope, k)
        except sqlite3.OperationalError:
            return None, 'vec_query_failed'
    return [r[0] for r in rows], None


def rrf(lists, k=60):
    sc = {}
    for lst in lists:
        for rank, pid in enumerate(lst, 1):
            sc[pid] = sc.get(pid, 0.0) + 1.0 / (k + rank)
    return sorted(sc, key=sc.get, reverse=True), sc


def _result_rows(conn, ids):
    if not ids:
        return {}
    ph = ','.join('?' * len(ids))
    rows = conn.execute(f"""
        SELECT p.id, p.book_id, p.pdf_page, p.printed_int, p.printed_inferred, p.h1, p.h2, p.h3,
               COALESCE(NULLIF(p.corrected_text, ''), p.text_raw) AS body,
               b.title, b.author, b.volume, b.file_path, b.file_name
        FROM pages p JOIN books b ON b.id = p.book_id WHERE p.id IN ({ph})""", ids).fetchall()
    return {r['id']: r for r in rows}


def _item(r, regex, match, score=None):
    pdf = resolve_pdf(r['file_path'], r['file_name'])
    return {
        'type': 'ocr_page', 'source': 'ocr',
        'page_id': r['id'], 'book_id': r['book_id'], 'book_title': r['title'],
        'author': r['author'] or None, 'volume': r['volume'] or None,
        'pdf_page': r['pdf_page'],
        'printed_page': r['printed_inferred'] if r['printed_inferred'] is not None else r['printed_int'],
        'path': [x for x in (r['h1'], r['h2'], r['h3']) if x],
        'heading': r['h3'] or r['h2'] or r['h1'] or None,
        'snippet_html': snippet_html(r['body'], regex),
        'pdf_path': pdf, 'pdf_missing': pdf is None,
        'match': match, 'score': None if score is None else round(score, 5),
    }


def run_search(raw_query, mode, scope, limit, qvec=None):
    """The search itself, shared by /api/ocr/search and the main app's federated /api/search.
    raw_query: as typed ("quotes" = exact phrase); scope: OCR-database book ids ([] = all);
    qvec: optional precomputed query embedding (see semantic_ids).
    -> (payload dict, http status). Never touches flask's request."""
    query = (raw_query or '').strip()
    mode = mode if mode in ('keyword', 'semantic', 'hybrid') else 'keyword'
    exact = len(query) >= 2 and query[0] == '"' and query[-1] == '"'
    if exact:
        query = query[1:-1].strip()
    qnorm = normalize(query)
    words = qnorm.split()
    empty = {'results': [], 'match_words': [], 'exact': exact, 'mode': mode,
             'semantic': {'requested': mode != 'keyword', 'used': False, 'reason': None}}
    if len(qnorm) < 2 or not words:
        return empty, 200
    if not os.path.isfile(cfg()['db_path']):
        return {**empty, 'status': 'error', 'message': 'OCR database not found'}, 503

    info = {'requested': mode != 'keyword', 'used': False, 'reason': None}
    conn = None
    try:
        conn = connect(vec=(mode != 'keyword' and VEC_OK))
        kw, fz, sem = [], set(), []
        if mode in ('keyword', 'hybrid'):
            kw = keyword_ids(conn, words, exact, scope, limit)
            if len(kw) < 5 and len(qnorm) >= 4 and not exact:
                extra = [i for i in fuzzy_ids(conn, qnorm, scope, limit) if i not in kw]
                fz = set(extra)
                kw = kw + extra
        if mode in ('semantic', 'hybrid'):
            sem, reason = semantic_ids(conn, query, scope, max(limit, 50), qvec)
            if sem is None:
                info['reason'], sem = reason, []
            else:
                info['used'] = True
        if mode == 'hybrid':
            ids, sc = rrf([kw, sem])
        elif mode == 'semantic':
            ids, sc = sem, {}
        else:
            ids, sc = kw, {}
        ids = ids[:limit]
        rows = _result_rows(conn, ids)
    finally:
        if conn is not None:
            conn.close()

    regex = None if mode == 'semantic' else highlight_regex(words, phrase=exact)
    semset, results = set(sem), []
    for pid in ids:
        r = rows.get(pid)
        if not r:
            continue
        in_kw, in_sem = pid in kw, pid in semset
        label = ('hybrid' if (in_kw and in_sem) else 'semantic' if in_sem
                 else 'fuzzy' if pid in fz else 'keyword')
        results.append(_item(r, regex if in_kw else None, label, sc.get(pid)))
    return {'results': results, 'match_words': [] if mode == 'semantic' else words,
            'exact': exact, 'mode': mode, 'semantic': info}, 200


@ocr_search_bp.route('/api/ocr/search', methods=['POST'])
def ocr_search():
    data = request.get_json(silent=True) or {}
    limit = min(max(_to_int(data.get('limit'), 50), 1), 200)
    scope = []
    for b in data.get('book_ids') or []:
        if _to_int(b, None) is not None:
            scope.append(int(b))
    payload, status = run_search(data.get('query'), data.get('mode'), scope, limit)
    return jsonify(payload), status


# ════════════════════════════════════════════════════════
#  Step 6 -- Ask: pages for the main app's /api/ask
#  This module only READS pages and hands back raw page text with its neighbouring pages. The main app owns
#  the prompt passages, the {{Rn}} tags and the citations (numbering runs across both sources there).
#  printed_page and pdf_page are always separate fields.
# ════════════════════════════════════════════════════════
_ASK_COLS = ("p.id, p.book_id, p.pdf_page, p.printed_int, p.printed_inferred, p.printed_suspect, "
             "p.h1, p.h2, p.h3, COALESCE(NULLIF(p.corrected_text, ''), p.text_raw) AS body, "
             "b.title, b.author, b.volume")


def _ask_neighbor_text(conn, rows):
    """{(books.id, pdf_page): text} for the page before and the page after each row (same book)."""
    keys = set()
    for r in rows:
        keys.add((r['book_id'], r['pdf_page'] - 1))
        keys.add((r['book_id'], r['pdf_page'] + 1))
    keys = sorted(keys)
    out = {}
    for i in range(0, len(keys), 200):
        chunk = keys[i:i + 200]
        cond = ' OR '.join('(book_id = ? AND pdf_page = ?)' for _ in chunk)
        params = [v for k in chunk for v in k]
        for b, pg, t in conn.execute(
                "SELECT book_id, pdf_page, COALESCE(NULLIF(corrected_text, ''), text_raw) FROM pages WHERE " + cond,
                params).fetchall():
            out[(b, pg)] = t or ''
    return out


def _ask_item(r, nb, stitch):
    return {
        'page_id': r['id'], 'book_id': r['book_id'], 'ocr_id': to_ocr_id(r['book_id']),
        'title': r['title'] or '', 'author': r['author'] or None, 'volume': r['volume'] or None,
        'pdf_page': r['pdf_page'], 'printed_page': _printed(r), 'printed_suspect': bool(r['printed_suspect']),
        'path': [x for x in (r['h1'], r['h2'], r['h3']) if x],
        'heading': r['h3'] or r['h2'] or r['h1'] or None,
        'text': r['body'] or '',
        'prev_text': nb.get((r['book_id'], r['pdf_page'] - 1), '') if stitch else '',
        'next_text': nb.get((r['book_id'], r['pdf_page'] + 1), '') if stitch else '',
    }


def ask_retrieve(question, scope, top_k, qvec=None, neighbors=True):
    """Pages for an Ask question: semantic first, keyword when the semantic index is unusable (the same order
    the main app uses for library.db).
    scope: OCR-database books.id list ([] = every scanned document); qvec: optional precomputed query
    embedding (the main app passes one when both databases share a model and dimension).
    -> {'items': [...best first...], 'mode': 'semantic' | 'keyword' | None, 'reason': None | str}
    'reason' is why semantic search was not used (the keyword fallback ran instead), or why nothing could run."""
    out = {'items': [], 'mode': None, 'reason': None}
    words = normalize(question).split()
    if not words:
        return out
    if not os.path.isfile(cfg()['db_path']):
        out['reason'] = 'ocr_unavailable'
        return out
    top_k = max(int(top_k), 1)
    conn = None
    try:
        try:
            conn = connect(vec=VEC_OK)
        except (sqlite3.Error, AttributeError):          # extension loading unavailable: keyword only
            conn = connect()
        ids, reason = semantic_ids(conn, question, scope, top_k, qvec)
        if ids is not None:
            out['mode'] = 'semantic'
        else:
            out['reason'] = reason
            out['mode'] = 'keyword'
            ids = keyword_ids(conn, words, False, scope, top_k)
        rows = {}
        for i in range(0, len(ids), 500):
            chunk = ids[i:i + 500]
            ph = ','.join('?' * len(chunk))
            for r in conn.execute(f"SELECT {_ASK_COLS} FROM pages p JOIN books b ON b.id = p.book_id "
                                  f"WHERE p.id IN ({ph})", chunk).fetchall():
                rows[r['id']] = r
        ordered = [rows[i] for i in ids if i in rows and (rows[i]['body'] or '').strip()]
        nb = _ask_neighbor_text(conn, ordered) if (neighbors and ordered) else {}
        out['items'] = [_ask_item(r, nb, neighbors) for r in ordered]
    finally:
        if conn is not None:
            conn.close()
    return out


def ask_pages(pairs, neighbors=True):
    """[(books.id, pdf_page), ...] -> the same item shape as ask_retrieve, in the same order. Used to rebuild a
    saved Ask block's passages from its citations; pages that no longer exist are skipped."""
    if not pairs or not os.path.isfile(cfg()['db_path']):
        return []
    conn = connect()
    try:
        rows = []
        for b, pg in pairs:
            r = conn.execute(f"SELECT {_ASK_COLS} FROM pages p JOIN books b ON b.id = p.book_id "
                             "WHERE p.book_id=? AND p.pdf_page=?", (b, pg)).fetchone()
            if r:
                rows.append(r)
        nb = _ask_neighbor_text(conn, rows) if (neighbors and rows) else {}
        return [_ask_item(r, nb, neighbors) for r in rows]
    finally:
        conn.close()


# ════════════════════════════════════════════════════════
#  Highlighting on the scanned page (Tesseract word boxes)
# ════════════════════════════════════════════════════════
def _lazy_ocr(book_id, pdf_page):
    """OCR one page now and store its boxes. -> (words, error). Serialised per page (two requests for the
    same page never OCR it twice) and capped at one Tesseract run at a time on the server."""
    c = cfg()
    exe = owb.find_tesseract(c['tess_path'])
    if not exe:
        return None, 'tesseract_not_found'
    with owb.page_lock(book_id, pdf_page):
        conn = connect()
        try:
            words = owb.load_page(conn, book_id, pdf_page, normalize)   # another request may have just done it
            if words is not None:
                return words, None
            r = conn.execute("SELECT file_path, file_name FROM books WHERE id=?", (book_id,)).fetchone()
        finally:
            conn.close()
        path = resolve_pdf(r['file_path'], r['file_name']) if r else None
        if not path:
            return None, 'pdf_missing'
        with owb.server_semaphore:
            try:
                words, mean, w, h = owb.ocr_pdf_page(path, pdf_page, c['tess_dpi'], exe, c['tess_lang'],
                                                     c['tess_psm'], c['tess_data'])
            except Exception as e:
                return None, f'ocr_failed: {type(e).__name__}: {e}'
        conn = connect()
        try:
            ensure_schema(conn)
            words = owb.save_page(conn, book_id, pdf_page, words, mean, w, h, normalize,
                                  'tesseract ' + owb.tesseract_version(exe), c['tess_lang'], c['tess_dpi'],
                                  c['tess_psm'])
            conn.commit()
        finally:
            conn.close()
        return words, None


@ocr_search_bp.route('/api/ocr/highlight/<int:book_id>/<int:pdf_page>')
def ocr_highlight(book_id, pdf_page):
    """Boxes of the query words on one scanned page.
    ?q=<the search query, as typed; "quotes" = exact phrase>
    -> {status, boxes: [[x0,y0,x1,y1], ...] as fractions 0..1 of the page (top-left origin),
        source: 'cache' | 'ocr' | 'none', reason}"""
    q = request.args.get('q', '')
    words, exact = owb.query_words(q, normalize)
    out = {'status': 'ok', 'boxes': [], 'source': 'none', 'reason': None, 'exact': exact, 'words': words}
    if not words:
        out['reason'] = 'empty_query'
        return jsonify(out)
    if not os.path.isfile(cfg()['db_path']):
        return _no_db()
    conn = connect()
    try:
        ensure_schema(conn)
        conn.commit()
        page_words = owb.load_page(conn, book_id, pdf_page, normalize)
    finally:
        conn.close()
    if page_words is not None:
        out['source'] = 'cache'
    elif cfg()['lazy_tess']:
        page_words, err = _lazy_ocr(book_id, pdf_page)
        if page_words is None:
            out['reason'] = err
            return jsonify(out)
        out['source'] = 'ocr'
    else:
        out['reason'] = 'no_boxes'
        return jsonify(out)
    boxes = owb.match_boxes(page_words, words, exact=exact)
    out['boxes'] = [[b[0] / owb.SCALE, b[1] / owb.SCALE, b[2] / owb.SCALE, b[3] / owb.SCALE] for b in boxes]
    if not boxes:
        out['reason'] = 'no_match_on_page'
    return jsonify(out)


# ════════════════════════════════════════════════════════
#  Info / pages / embedding job endpoints
# ════════════════════════════════════════════════════════
def _no_db():
    return jsonify({'status': 'error', 'message': 'OCR database not found'}), 503


def _count(conn, sql):
    try:
        return conn.execute(sql).fetchone()[0]
    except sqlite3.OperationalError:
        return None


@ocr_search_bp.route('/api/ocr/status')
def ocr_status():
    c = cfg()
    if not os.path.isfile(c['db_path']):
        return jsonify({'available': False, 'db_exists': False})
    conn = connect(vec=VEC_OK)
    try:
        ensure_schema(conn)
        pages = conn.execute("SELECT COUNT(*) FROM pages WHERE status='done'").fetchone()[0]
        emb = _count(conn, "SELECT COUNT(*) FROM page_embeddings") or 0
        books = conn.execute("SELECT COUNT(*) FROM books").fetchone()[0]
        boxed = conn.execute("SELECT COUNT(*) FROM word_boxes").fetchone()[0]
        exe = owb.find_tesseract(c['tess_path'])
        out = {'available': True, 'db_exists': True, 'books': books, 'pages_done': pages,
               'pages_embedded': emb, 'model': c['model'], 'dim': _meta(conn, 'embed_dim'),
               'embed_model_in_index': _meta(conn, 'embed_model'), 'normalizer': _meta(conn, 'normalizer'),
               'vec_available': VEC_OK, 'semantic_ready': bool(VEC_OK and emb and c['query_key']),
               'vec_index_rows': _count(conn, "SELECT COUNT(*) FROM vec_pages") if VEC_OK else None,
               'bin_index_rows': _count(conn, "SELECT COUNT(*) FROM vec_pages_bin") if VEC_OK else None,
               'bin_prefilter_enabled': c['bin_enabled'],
               'pages_with_boxes': boxed, 'tesseract': exe, 'lazy_tesseract': c['lazy_tess'],
               'api_keys': len(c['keys']), 'query_key_set': bool(c['query_key']),
               'config_ini': {'path': c['ini_path'], 'found': c['ini_found'], 'sections': c['ini_sections']}}
        conn.commit()
    finally:
        conn.close()
    return jsonify(out)


@ocr_search_bp.route('/api/ocr/books')
def ocr_books():
    if not os.path.isfile(cfg()['db_path']):
        return _no_db()
    conn = connect()
    try:
        ensure_schema(conn)
        rows = conn.execute("""
            SELECT b.id, b.title, b.author, b.volume, b.total_pages, b.file_path, b.file_name,
              (SELECT COUNT(*) FROM pages p WHERE p.book_id=b.id AND p.status='done')  AS pages_done,
              (SELECT COUNT(*) FROM pages p WHERE p.book_id=b.id AND p.status='error') AS pages_error,
              (SELECT COUNT(*) FROM page_embeddings e WHERE e.book_id=b.id)            AS pages_embedded,
              (SELECT COUNT(*) FROM word_boxes w WHERE w.book_id=b.id)                 AS pages_boxed
            FROM books b ORDER BY b.title, b.volume""").fetchall()
        conn.commit()
    finally:
        conn.close()
    return jsonify({'books': [{
        'id': r['id'], 'title': r['title'], 'author': r['author'] or None, 'volume': r['volume'] or None,
        'total_pages': r['total_pages'], 'pages_done': r['pages_done'], 'pages_error': r['pages_error'],
        'pages_embedded': r['pages_embedded'], 'pages_boxed': r['pages_boxed'],
        'pdf_path': resolve_pdf(r['file_path'], r['file_name'])}
        for r in rows]})


def _toc_sources(conn, book_id):
    """Which `sections` sources to show for a book: pdf_outline and gemini rows together when either exists;
    `toc` rows only as a fallback when the book has neither. Returns a tuple of source names (never empty)."""
    try:
        have = {r[0] for r in conn.execute("SELECT DISTINCT source FROM sections WHERE book_id=?", (book_id,))}
    except sqlite3.OperationalError:                    # pipeline has not produced sections yet
        return ('',)
    pick = tuple(x for x in ('pdf_outline', 'gemini') if x in have)
    if not pick and 'toc' in have:
        pick = ('toc',)
    return pick or ('',)


def _in(srcs):
    return "(" + ",".join("?" * len(srcs)) + ")"


@ocr_search_bp.route('/api/ocr/page/<int:book_id>/<int:pdf_page>')
def ocr_page(book_id, pdf_page):
    if not os.path.isfile(cfg()['db_path']):
        return _no_db()
    conn = connect()
    try:
        r = conn.execute("""SELECT p.*, b.title, b.author, b.volume, b.file_path, b.file_name
                            FROM pages p JOIN books b ON b.id = p.book_id
                            WHERE p.book_id=? AND p.pdf_page=?""", (book_id, pdf_page)).fetchone()
        if not r:
            return jsonify({'status': 'error', 'message': 'page not found'}), 404
        _srcs = _toc_sources(conn, book_id)
        heads = conn.execute("SELECT level, heading_text, source FROM sections WHERE book_id=? AND pdf_page=? "
                             "AND source IN " + _in(_srcs) + " ORDER BY pdf_page, CASE source WHEN 'pdf_outline' THEN 0 WHEN 'gemini' THEN 1 ELSE 2 END, seq",
                             (book_id, pdf_page, *_srcs)).fetchall()
    finally:
        conn.close()
    pdf = resolve_pdf(r['file_path'], r['file_name'])
    return jsonify({
        'status': 'ok', 'book_id': book_id, 'book_title': r['title'], 'author': r['author'] or None,
        'pdf_page': pdf_page, 'pdf_path': pdf, 'pdf_missing': pdf is None,
        'printed_page': r['printed_inferred'] if r['printed_inferred'] is not None else r['printed_int'],
        'printed_suspect': bool(r['printed_suspect']), 'ocr_status': r['status'], 'error': r['error'],
        'path': [x for x in (r['h1'], r['h2'], r['h3']) if x],
        'headings': [{'level': h['level'], 'text': h['heading_text'], 'source': h['source']} for h in heads],
        'text': r['corrected_text'] or r['text_raw'], 'text_is_corrected': bool(r['corrected_text'])})


@ocr_search_bp.route('/api/ocr/embed/start', methods=['POST'])
@ocr_search_bp.route('/api/ocr/embed/status')
@ocr_search_bp.route('/api/ocr/embed/stop', methods=['POST'])
def embed_moved():
    """Placeholder so an old test UI gets a readable message; delete once the UI no longer has embed buttons."""
    return jsonify({'status': 'error', 'running': False,
                    'message': 'Embedding now runs in gemini_ocr_pipeline (Embeddings section, or --embed).'}), 410


# ════════════════════════════════════════════════════════
#  Step 2 -- bridge to the main app's reader
#  OCR books get ids in their own range (id_base + books.id) so the front end can hold scanned and library
#  books in one list without collisions. Everything below takes / returns that "OCR id"; the helpers
#  convert back to the OCR database's own books.id.
# ════════════════════════════════════════════════════════
def to_ocr_id(db_id):
    """OCR database books.id -> id used by the main app's front end."""
    return cfg()['id_base'] + int(db_id)


# ── id-range guard ──────────────────────────────────────
# Library ids are 1..N and scanned ids are id_base+1... Nothing may ever make the two ranges overlap, otherwise a
# library book would be opened/searched/asked about as a scanned document (or the reverse). The library's highest
# book id is compared with id_base; on overlap the bridge switches itself off (every id is then treated as a library
# id and /api/ocr/* answers 503 with the reason) instead of guessing. The check is cached briefly, so a library
# that later grows into the range is caught too. NOTE: id_base must never be changed once tabs, bookmarks, read log
# or Ask history exist -- they store reserved ids, and a different id_base would point them at other documents.
_ID_GUARD_TTL = 60.0
_id_guard = {'at': 0.0, 'base': None, 'info': None}


def _library_db_path():
    for name in ('app', '__main__'):
        p = getattr(sys.modules.get(name), 'DB_PATH', None)
        if p:
            return str(p)
    return str(BASE_DIR / 'library.db')


def library_max_book_id(readonly=False):
    """Highest books.id in library.db, 0 for an empty library, None when it cannot be read.
    readonly=True opens the file with mode=ro (what the AI tools use); the query is a SELECT either way."""
    path = _library_db_path()
    if not os.path.isfile(path):
        return None
    conn = None
    try:
        if readonly:
            conn = sqlite3.connect(Path(path).resolve().as_uri() + '?mode=ro', uri=True, timeout=10)
        else:
            conn = sqlite3.connect(path, timeout=10)
        r = conn.execute("SELECT MAX(id) FROM books").fetchone()
        return int(r[0]) if r and r[0] is not None else 0
    except (sqlite3.Error, TypeError, ValueError):
        return None
    finally:
        if conn is not None:
            conn.close()


def id_range_status(force=False, readonly=False):
    """{'ok': bool, 'id_base', 'library_max_id', 'problem': str|None, 'warning': str|None}. ok is False only on a
    proven overlap; an unreadable library gives ok True plus a warning (nothing to compare against)."""
    base = cfg()['id_base']
    now = time.time()
    if (not force and _id_guard['info'] is not None and _id_guard['base'] == base
            and now - _id_guard['at'] < _ID_GUARD_TTL):
        return _id_guard['info']
    lib_max = library_max_book_id(readonly)
    info = {'ok': True, 'id_base': base, 'library_max_id': lib_max, 'problem': None, 'warning': None}
    if lib_max is None:
        info['warning'] = 'تعذّرت قراءة أعلى رقم كتاب في المكتبة؛ لم يُتحقق من تعارض نطاق الأرقام.'
    elif lib_max >= base:
        info['ok'] = False
        info['problem'] = ('تعارض في نطاق الأرقام: أعلى رقم كتاب في المكتبة (%d) يساوي id_base (%d) أو يتجاوزه. '
                           'ارفع id_base في ocr_search_config.json إلى قيمة أكبر بكثير من أرقام المكتبة '
                           '(مثل 10000000) — ولا تغيّره بعد ذلك.' % (lib_max, base))
    elif lib_max * 2 >= base:
        info['warning'] = 'أرقام المكتبة بلغت نصف id_base (%d من %d)؛ ارفع id_base قبل أن تقترب منه.' % (lib_max, base)
    if not info['ok'] and _id_guard.get('logged') != (base, lib_max):
        print('[ERROR] OCR bridge disabled: ' + info['problem'])
        _id_guard['logged'] = (base, lib_max)
    _id_guard.update(at=now, base=base, info=info)
    return info


def id_range_problem():
    """The reason the bridge is disabled (id overlap), or None."""
    return id_range_status()['problem']


def from_ocr_id(ocr_id):
    """Front-end id -> OCR database books.id, or None when the id is not in the OCR range (or the id ranges
    overlap, see id_range_status: then every id counts as a library id)."""
    try:
        n = int(ocr_id) - cfg()['id_base']
    except (TypeError, ValueError):
        return None
    if n <= 0 or id_range_problem():
        return None
    return n


def is_ocr_id(book_id):
    return from_ocr_id(book_id) is not None


@ocr_search_bp.before_request
def _guard_id_range():
    """Every /api/ocr/* route is refused while the reserved id range overlaps the library's ids
    (the status route stays open so the problem can be read)."""
    path = request.path
    if path.startswith('/api/ocr/') and path != '/api/ocr/bridge/status':
        problem = id_range_problem()
        if problem:
            return _err(problem, 503, error_code='id_range_conflict')
    return None


def _err(message, code, **extra):
    return jsonify(dict({'status': 'error', 'message': message}, **extra)), code


def _printed(r):
    return r['printed_inferred'] if r['printed_inferred'] is not None else r['printed_int']


def _book_row(conn, ocr_id):
    bid = from_ocr_id(ocr_id)
    if bid is None:
        return None
    return conn.execute("SELECT * FROM books WHERE id=?", (bid,)).fetchone()


# ── scanned-library list ────────────────────────────────
@ocr_search_bp.route('/api/ocr/library')
def ocr_library():
    """One row per scanned book: id (OCR range), title, author, kind, page count, PDF-missing flag."""
    if not os.path.isfile(cfg()['db_path']):
        return _no_db()
    conn = connect()
    try:
        rows = conn.execute("""
            SELECT b.*,
              (SELECT COUNT(*) FROM pages p WHERE p.book_id=b.id)                      AS n_pages,
              (SELECT COUNT(*) FROM pages p WHERE p.book_id=b.id AND p.status='done')  AS n_done
            FROM books b ORDER BY b.title, b.volume""").fetchall()
    finally:
        conn.close()
    books = []
    for r in rows:
        keys = r.keys()
        kind = (r['kind'] if 'kind' in keys else None) or 'scanned'
        books.append({
            'id': to_ocr_id(r['id']), 'db_id': r['id'], 'source': 'ocr',
            'title': r['title'], 'author': r['author'] or None, 'volume': r['volume'] or None,
            'kind': kind,
            'category': (r['category'] if 'category' in keys else None) or None,
            'page_count': r['total_pages'] or r['n_pages'], 'pages_done': r['n_done'],
            'pdf_missing': resolve_pdf(r['file_path'], r['file_name']) is None})
    return jsonify({'status': 'ok', 'id_base': cfg()['id_base'], 'books': books})


# ── change token for the front-end panel ────────────────
@ocr_search_bp.route('/api/ocr/library/version')
def ocr_library_version():
    """Cheap change token for the OCR panel in the main app: it polls this and only refetches /api/ocr/library
    (and the open books' structure) when `sig` differs. Covers books added/removed, metadata edits (title, author,
    volume, kind, updated_at) and the TOC (`sections`). Page-by-page OCR progress alone does NOT change it."""
    if not os.path.isfile(cfg()['db_path']):
        return _no_db()
    conn = connect()
    try:
        sql = ("SELECT COUNT(*), COALESCE(MAX(updated_at), ''), "
               "COALESCE(SUM(LENGTH(COALESCE(title,'')) + LENGTH(COALESCE(author,'')) + LENGTH(COALESCE(volume,'')) "
               "+ LENGTH(COALESCE(kind,''))%s), 0) FROM books")
        try:
            n, last, meta = conn.execute(sql % " + LENGTH(COALESCE(category,''))").fetchone()
        except sqlite3.OperationalError:                # older database without the category column
            n, last, meta = conn.execute(sql % "").fetchone()
        try:
            sn, smax = conn.execute("SELECT COUNT(*), COALESCE(MAX(id), 0) FROM sections").fetchone()
        except sqlite3.OperationalError:                # pipeline has not produced sections yet
            sn, smax = 0, 0
    finally:
        conn.close()
    return jsonify({'status': 'ok', 'sig': '%s|%s|%s|%s|%s' % (n, last, meta, sn, smax)})


# ── per-document structure: TOC + page labels ───────────
@ocr_search_bp.route('/api/ocr/books/<int:ocr_id>/structure')
def ocr_structure(ocr_id):
    """TOC from `sections` and the PDF-page <-> printed-page mapping.
    pages.rows is [[pdf_page, printed_page|null, suspect 0/1], ...] (compact: books can have thousands of pages).
    printed_to_pdf maps printed page -> PDF page using only non-suspect pages (first occurrence wins);
    printed numbers that occur on several non-suspect pages are listed in duplicate_printed."""
    if not os.path.isfile(cfg()['db_path']):
        return _no_db()
    conn = connect()
    try:
        b = _book_row(conn, ocr_id)
        if not b:
            return _err('الكتاب غير موجود', 404)
        pages = conn.execute("SELECT pdf_page, printed_int, printed_inferred, printed_suspect FROM pages "
                             "WHERE book_id=? ORDER BY pdf_page", (b['id'],)).fetchall()
        try:
            _srcs = _toc_sources(conn, b['id'])
            secs = conn.execute("SELECT seq, level, heading_text, pdf_page, source FROM sections "
                                "WHERE book_id=? AND source IN " + _in(_srcs) + " ORDER BY pdf_page, CASE source WHEN 'pdf_outline' THEN 0 WHEN 'gemini' THEN 1 ELSE 2 END, seq",
                                (b['id'], *_srcs)).fetchall()
        except sqlite3.OperationalError:                # pipeline has not produced sections yet
            secs = []
    finally:
        conn.close()
    rows, printed_by_pdf, to_pdf, dupes, suspect = [], {}, {}, set(), []
    for r in pages:
        pr, sus = _printed(r), bool(r['printed_suspect'])
        printed_by_pdf[r['pdf_page']] = (pr, sus)
        rows.append([r['pdf_page'], pr, 1 if sus else 0])
        if sus:
            suspect.append(r['pdf_page'])
        elif pr is not None:
            if str(pr) in to_pdf:
                dupes.add(pr)
            else:
                to_pdf[str(pr)] = r['pdf_page']
    toc = []
    for i, s in enumerate(secs):          # the stored seq can repeat (e.g. many 0s): use the row position as the unique id
        pr, sus = printed_by_pdf.get(s['pdf_page'], (None, False))
        toc.append({'seq': i, 'level': s['level'], 'text': s['heading_text'], 'pdf_page': s['pdf_page'],
                    'printed_page': pr, 'printed_suspect': sus, 'source': s['source']})
    return jsonify({
        'status': 'ok', 'id': ocr_id, 'book_title': b['title'], 'total_pages': b['total_pages'] or len(rows),
        'pdf_missing': resolve_pdf(b['file_path'], b['file_name']) is None,
        'toc': toc,
        'pages': {'columns': ['pdf_page', 'printed_page', 'suspect'], 'rows': rows},
        'printed_to_pdf': to_pdf, 'suspect_pages': suspect, 'duplicate_printed': sorted(dupes)})


# ── PDF serving: same pdf_meta / pdf_range contract as the main reader ──
_PDF_PATH_CACHE = {}          # ocr_id -> (Path, expiry): pdf_range fires hundreds of times per page; skip the DB + disk search
_PDF_PATH_TTL = 30.0


def _resolve_ocr_pdf(ocr_id):
    """-> (Path, None) or (None, (response, status)). Shared by pdf_meta and pdf_range (like app.py's
    _resolve_linked_pdf_path) so both apply identical validation."""
    hit = _PDF_PATH_CACHE.get(ocr_id)
    if hit and hit[1] > time.time() and hit[0].is_file():
        return hit[0], None
    _PDF_PATH_CACHE.pop(ocr_id, None)
    conn = connect()
    try:
        b = _book_row(conn, ocr_id)
    finally:
        conn.close()
    if not b:
        return None, _err('الكتاب غير موجود', 404)
    path = resolve_pdf(b['file_path'], b['file_name'])
    if not path:
        msg = ('الملف المرتبط لم يعد موجوداً في مساره المحفوظ' if b['file_path']
               else 'لا يوجد ملف مصور مرتبط بهذا الكتاب')
        return None, _err(msg, 404, code='pdf_missing', relink=True)
    _PDF_PATH_CACHE[ocr_id] = (Path(path), time.time() + _PDF_PATH_TTL)
    return Path(path), None


_FAST_PDF_CHECKED = {}     # path -> (mtime_ns, size) of a PDF already checked/fixed


def _ensure_fast_pdf(path_obj, ocr_id=None):
    """First open of a scanned PDF: if it is still linearized ("fast web view"), de-linearize it once, the same
    step the relink route does. Otherwise pdf.js downloads the WHOLE file before showing it. PDFs added by the
    OCR pipeline never pass through the relink route, so this is where they get the fix.
    The rewrite changes the file's bytes, so its SHA-256 is re-stored in books.file_hash: the OCR pipeline
    identifies a book by that hash, and without the update it would treat the fixed file as a new book.
    Never raises."""
    try:
        st = path_obj.stat()
        key, sig = str(path_obj), (st.st_mtime_ns, st.st_size)
        if _FAST_PDF_CHECKED.get(key) == sig:
            return
        with open(path_obj, 'rb') as f:
            linearized = b'/Linearized' in f.read(2048)
        if linearized:
            how = _delinearize(path_obj)
            if how in ('app', 'local') and ocr_id is not None:
                import hashlib
                h = hashlib.sha256()
                with open(path_obj, 'rb') as f:
                    for chunk in iter(lambda: f.read(1 << 20), b''):
                        h.update(chunk)
                conn = connect()
                try:
                    conn.execute("UPDATE books SET file_hash=? WHERE id=?", (h.hexdigest(), from_ocr_id(ocr_id)))
                    conn.commit()
                finally:
                    conn.close()
        st = path_obj.stat()                          # the rewrite changes mtime/size: remember the new state
        _FAST_PDF_CHECKED[key] = (st.st_mtime_ns, st.st_size)
    except Exception as e:
        print(f"fast-PDF check skipped for {path_obj}: {e}")


@ocr_search_bp.route('/api/ocr/books/<int:ocr_id>/pdf_meta')
def ocr_pdf_meta(ocr_id):
    """Total byte size only, so the viewer can build its PDFDataRangeTransport (a cheap stat())."""
    if not os.path.isfile(cfg()['db_path']):
        return _no_db()
    path_obj, err = _resolve_ocr_pdf(ocr_id)
    if err:
        return err
    _ensure_fast_pdf(path_obj, ocr_id)       # before the viewer starts fetching ranges
    return jsonify({'status': 'ok', 'size': path_obj.stat().st_size})


@ocr_search_bp.route('/api/ocr/books/<int:ocr_id>/pdf_range')
def ocr_pdf_range(ocr_id):
    """One small byte range, base64 inside JSON (same response shape as the main reader's pdf_range, which
    exists to keep download managers from sniffing a '%PDF-' response). Query: start, length."""
    if not os.path.isfile(cfg()['db_path']):
        return _no_db()
    path_obj, err = _resolve_ocr_pdf(ocr_id)
    if err:
        return err
    try:
        start = int(request.args.get('start', ''))
        length = int(request.args.get('length', ''))
    except ValueError:
        return _err('start/length غير صالحين', 400)
    if start < 0 or length <= 0:
        return _err('start/length غير صالحين', 400)
    import base64
    with open(path_obj, 'rb') as f:
        f.seek(start)
        chunk = f.read(length)
    resp = jsonify({'status': 'ok', 'start': start, 'data': base64.b64encode(chunk).decode('ascii')})
    resp.headers['Cache-Control'] = 'no-store'
    return resp


# ── relink a missing PDF (same rules as the main app's pdf_link endpoints) ──
def _delinearize(path_obj):
    """Strip "fast web view" linearization before the file is served through the range transport (see
    app.py _delinearize_pdf_in_place for why). Uses the main app's function when it is loaded in this process,
    otherwise an identical local copy. -> 'app' | 'local' (rewritten OK) | 'failed' (tried, file left as it was)
    | 'unavailable' (pikepdf missing). Never raises; the original file is untouched unless the rewrite succeeded."""
    for name in ('app', '__main__'):
        fn = getattr(sys.modules.get(name), '_delinearize_pdf_in_place', None)
        if callable(fn):
            try:
                ok = fn(path_obj)
            except Exception as e:
                print(f"de-linearize error for {path_obj}: {e}")
                return 'failed'
            return 'failed' if ok is False else 'app'      # None (an older app.py that returns nothing) = assume OK
    try:
        import pikepdf
    except ImportError:
        return 'unavailable'
    tmp = path_obj.with_suffix(path_obj.suffix + '.delinearize_tmp')
    try:
        with pikepdf.open(str(path_obj)) as pdf:
            pdf.save(str(tmp))
        tmp.replace(path_obj)
        return 'local'
    except Exception as e:
        print(f"pikepdf de-linearize error for {path_obj}: {e}")
        try:
            tmp.unlink()
        except OSError:
            pass
        return 'failed'


@ocr_search_bp.route('/api/ocr/books/<int:ocr_id>/pdf_link', methods=['GET', 'POST'])
def ocr_pdf_link(ocr_id):
    """GET: where the PDF is now. POST {pdf_path}: point this book at a PDF (absolute path, referenced not copied),
    de-linearize it and store the path in the OCR database's books.file_path. books.file_name is left alone."""
    _PDF_PATH_CACHE.pop(ocr_id, None)    # a relink changes the file: never serve the cached path
    if not os.path.isfile(cfg()['db_path']):
        return _no_db()
    conn = connect()
    try:
        b = _book_row(conn, ocr_id)
        if not b:
            return _err('الكتاب غير موجود', 404)
        if request.method == 'GET':
            found = resolve_pdf(b['file_path'], b['file_name'])
            return jsonify({'status': 'ok', 'pdf_path': found, 'stored_path': b['file_path'] or None,
                            'linked': found is not None})
        data = request.get_json(silent=True) or {}
        pdf_path = (data.get('pdf_path') or '').strip()
        if not pdf_path:
            return _err('لم يتم إدخال مسار الملف', 400)
        path_obj = Path(pdf_path)
        if not path_obj.is_absolute():
            return _err('يجب إدخال مسار مطلق للملف', 400)
        if not path_obj.exists():
            return _err('الملف غير موجود في هذا المسار', 400)
        if path_obj.suffix.lower() != '.pdf':
            return _err('الملف المحدد ليس PDF', 400)
        how = _delinearize(path_obj)
        conn.execute("UPDATE books SET file_path=? WHERE id=?", (str(path_obj), b['id']))
        conn.commit()
    finally:
        conn.close()
    # The link is saved either way (the file still opens), but the caller is told whether the performance fix
    # applied: a file that stayed linearized can make pdf.js fetch the whole file instead of ranges.
    done = how in ('app', 'local')
    out = {'status': 'ok', 'pdf_path': str(path_obj), 'delinearized': how, 'delinearize_ok': done}
    if not done:
        out['warning'] = ('تم ربط الملف، لكن تعذّرت معالجته للقراءة السريعة (إزالة التخطيط الخطّي)؛ قد يكون فتحه بطيئًا.'
                          if how == 'failed' else
                          'تم ربط الملف دون معالجته للقراءة السريعة لأن مكتبة pikepdf غير مثبتة؛ قد يكون فتحه بطيئًا.')
    return jsonify(out)


# ── page text (machine-extracted) ───────────────────────
@ocr_search_bp.route('/api/ocr/books/<int:ocr_id>/page/<int:pdf_page>/text')
def ocr_page_text(ocr_id, pdf_page):
    """The OCR text of one PDF page. Always flagged machine_extracted: it is Gemini OCR output, not the book's
    own text; human_corrected says whether a corrected_text exists (and is what is returned)."""
    if not os.path.isfile(cfg()['db_path']):
        return _no_db()
    conn = connect()
    try:
        b = _book_row(conn, ocr_id)
        if not b:
            return _err('الكتاب غير موجود', 404)
        r = conn.execute("SELECT * FROM pages WHERE book_id=? AND pdf_page=?", (b['id'], pdf_page)).fetchone()
    finally:
        conn.close()
    if not r:
        return _err('الصفحة غير موجودة', 404)
    corrected = (r['corrected_text'] or '').strip()
    return jsonify({
        'status': 'ok', 'id': ocr_id, 'book_title': b['title'], 'pdf_page': pdf_page,
        'printed_page': _printed(r), 'printed_suspect': bool(r['printed_suspect']),
        'path': [x for x in (r['h1'], r['h2'], r['h3']) if x],
        'text': (r['corrected_text'] if corrected else r['text_raw']) or '',
        'machine_extracted': True, 'human_corrected': bool(corrected), 'ocr_status': r['status'],
        'error': r['error'],
        'notice': 'نص مستخرج آلياً من الصورة (OCR) وقد يحتوي على أخطاء؛ المرجع هو الصفحة المصورة.'})


# ── bridge status ───────────────────────────────────────
@ocr_search_bp.route('/api/ocr/bridge/status')
def ocr_bridge_status():
    """Is the bridge usable, and what is it looking at: DB, id range, pdf_dirs, books whose PDF cannot be found."""
    import importlib.util
    c = cfg()
    out = {
        'status': 'ok', 'id_base': c['id_base'], 'db_path': c['db_path'], 'db_exists': os.path.isfile(c['db_path']),
        'id_range': id_range_status(force=True),
        'config_json_found': (BASE_DIR / 'ocr_search_config.json').is_file(),
        'pdf_dirs': [{'path': d, 'exists': os.path.isdir(d)} for d in c['pdf_dirs']],
        'pikepdf': importlib.util.find_spec('pikepdf') is not None,
        'pymupdf': bool(importlib.util.find_spec('pymupdf') or importlib.util.find_spec('fitz')),
        'books': None, 'books_pdf_missing': None, 'missing_sample': []}
    if out['db_exists']:
        conn = connect()
        try:
            rows = conn.execute("SELECT id, title, file_path, file_name FROM books").fetchall()
        finally:
            conn.close()
        missing = [r for r in rows if resolve_pdf(r['file_path'], r['file_name']) is None]
        out.update(books=len(rows), books_pdf_missing=len(missing),
                   missing_sample=[{'id': to_ocr_id(r['id']), 'title': r['title']} for r in missing[:25]])
    return jsonify(out)


# ════════════════════════════════════════════════════════
#  Read-only helpers for the AI tools (chat_bp.py and the MCP server)
#  Everything below takes a connection that the CALLER opened read-only (see ro_connect) and returns plain
#  dicts / lists. Nothing here opens the database read-write, writes, or calls flask's request. connect()
#  above is read-write and must never be used for AI access.
# ════════════════════════════════════════════════════════
def reader_id_base():
    """The id_base the main app uses (ocr_search_config.json); an MCP process reads the same file, so ids match."""
    return cfg()['id_base']


def reader_id_status():
    """id_range_status() with the library's highest id read through a read-only connection."""
    return id_range_status(readonly=True)


def ro_connect(vec=False, timeout=30):
    """A connection to the OCR database that cannot write (mode=ro + query_only), rows as sqlite3.Row.
    vec=True also loads sqlite-vec (needed for semantic search only)."""
    path = Path(cfg()['db_path']).resolve()
    if not path.is_file():
        raise sqlite3.OperationalError('OCR database not found')
    conn = sqlite3.connect(path.as_uri() + '?mode=ro', uri=True, timeout=timeout)
    conn.row_factory = sqlite3.Row
    try:
        if vec:
            if not VEC_OK:
                raise sqlite3.OperationalError('sqlite-vec is not installed')
            conn.enable_load_extension(True)
            sqlite_vec.load(conn)
            conn.enable_load_extension(False)
        conn.execute('PRAGMA query_only=ON')
        return conn
    except Exception:
        conn.close()
        raise


def read_index_meta(conn):
    """{'model': embedding model the page index was built with (or None), 'dim': int|None, 'ready': bool}
    without any write and without loading sqlite-vec (ready = the vec_pages table exists)."""
    try:
        model, dim = _meta(conn, 'embed_model'), _index_dim(conn)
        ready = conn.execute("SELECT 1 FROM sqlite_master WHERE name='vec_pages'").fetchone() is not None
    except sqlite3.Error:
        return {'model': None, 'dim': None, 'ready': False}
    return {'model': model, 'dim': dim, 'ready': ready}


def read_books(conn):
    """Every scanned document: [{'db_id', 'ocr_id', 'title', 'author', 'volume', 'total_pages', 'kind'}]."""
    conn.row_factory = sqlite3.Row
    cols = {r[1] for r in conn.execute("PRAGMA table_info(books)")}
    kind = 'kind' if 'kind' in cols else 'NULL'
    rows = conn.execute(f"SELECT id, title, author, volume, total_pages, {kind} AS kind FROM books "
                        "ORDER BY title, volume, id").fetchall()
    return [{'db_id': r['id'], 'ocr_id': to_ocr_id(r['id']), 'title': r['title'] or '', 'author': r['author'] or '',
             'volume': r['volume'] or '', 'total_pages': r['total_pages'] or 0, 'kind': r['kind'] or 'scanned'}
            for r in rows]


def read_book(conn, db_id):
    """One scanned document by the OCR database's own books.id (not the reserved id), or None."""
    conn.row_factory = sqlite3.Row
    r = conn.execute("SELECT id, title, author, volume, total_pages FROM books WHERE id=?", (int(db_id),)).fetchone()
    if not r:
        return None
    mx = conn.execute("SELECT MAX(pdf_page) FROM pages WHERE book_id=?", (r['id'],)).fetchone()[0] or 0
    return {'db_id': r['id'], 'ocr_id': to_ocr_id(r['id']), 'title': r['title'] or '', 'author': r['author'] or '',
            'volume': r['volume'] or '', 'total_pages': max(mx, r['total_pages'] or 0), 'last_pdf_page': mx}


def read_existing_ids(conn, db_ids):
    """The ids of db_ids that exist in the OCR database's books table."""
    ids = sorted({int(i) for i in db_ids})
    if not ids:
        return []
    ph = ','.join('?' * len(ids))
    return [r[0] for r in conn.execute(f"SELECT id FROM books WHERE id IN ({ph})", ids).fetchall()]


_READ_PAGE_COLS = ("p.id, p.book_id, p.pdf_page, p.printed_int, p.printed_inferred, p.printed_suspect, p.status, "
                   "p.h1, p.h2, p.h3, COALESCE(NULLIF(p.corrected_text, ''), p.text_raw) AS body, "
                   "b.title, b.author, b.volume")


def _read_page_item(r, match=None, score=None):
    return {'page_id': r['id'], 'db_id': r['book_id'], 'ocr_id': to_ocr_id(r['book_id']),
            'title': r['title'] or '', 'author': r['author'] or '', 'volume': r['volume'] or '',
            'pdf_page': r['pdf_page'], 'printed_page': _printed(r), 'printed_suspect': bool(r['printed_suspect']),
            'heading': r['h3'] or r['h2'] or r['h1'] or None, 'text': r['body'] or '',
            'match': match, 'score': None if score is None else round(score, 5)}


def read_search(conn, query, mode, scope, limit, qvec=None, exact=False):
    """Keyword or semantic search with a caller-supplied read-only connection.
    mode: 'keyword' (words; fuzzy OCR-tolerant top-up when few hits) | 'semantic' (needs a vec-enabled connection).
    scope: OCR-database books.id list ([] / None = every document). qvec: the query embedding (semantic).
    -> {'items': [read-page items, best first], 'semantic': {'requested', 'used', 'reason'}}"""
    conn.row_factory = sqlite3.Row
    scope = [int(x) for x in (scope or [])]
    limit = max(1, int(limit))
    info = {'requested': mode == 'semantic', 'used': False, 'reason': None}
    query = (query or '').strip()
    out = {'items': [], 'semantic': info}
    if mode == 'semantic':
        ids, reason = semantic_ids(conn, query, scope, limit, qvec)
        if ids is None:
            info['reason'] = reason
            return out
        info['used'] = True
        kind = {i: 'semantic' for i in ids}
    else:
        if len(query) >= 2 and query[0] == '"' and query[-1] == '"':
            query, exact = query[1:-1].strip(), True
        qnorm = normalize(query)
        words = qnorm.split()
        if len(qnorm) < 2 or not words:
            return out
        ids = keyword_ids(conn, words, exact, scope, limit)
        kind = {i: 'keyword' for i in ids}
        if len(ids) < 5 and len(qnorm) >= 4 and not exact:
            for i in fuzzy_ids(conn, qnorm, scope, limit):
                if i not in kind:
                    kind[i] = 'fuzzy'
                    ids.append(i)
        ids = ids[:limit]
    rows = {}
    for i in range(0, len(ids), 500):
        chunk = ids[i:i + 500]
        ph = ','.join('?' * len(chunk))
        for r in conn.execute(f"SELECT {_READ_PAGE_COLS} FROM pages p JOIN books b ON b.id = p.book_id "
                              f"WHERE p.id IN ({ph})", chunk).fetchall():
            rows[r['id']] = r
    for pid in ids:
        r = rows.get(pid)
        if r is not None and (r['body'] or '').strip():
            out['items'].append(_read_page_item(r, kind.get(pid)))
    return out


def read_pages(conn, db_id, first, last, numbering='pdf'):
    """Pages first..last of ONE scanned document, in order.
    numbering 'pdf' (the PDF's own page numbers) or 'printed' (the numbers printed on the pages; only pages whose
    printed number is trusted - not flagged suspect - are matched, first occurrence wins).
    -> {'rows': [{'pdf_page','printed_page','printed_suspect','status','heading','text'}], 'last_pdf_page': int,
        'printed_min','printed_max' (printed numbering only), 'error': None | 'no_printed_numbers' | 'printed_range_empty'}"""
    conn.row_factory = sqlite3.Row
    db_id, first, last = int(db_id), int(first), int(last)
    total = conn.execute("SELECT COALESCE(MAX(pdf_page), 0) FROM pages WHERE book_id=?", (db_id,)).fetchone()[0]
    res = {'rows': [], 'last_pdf_page': total, 'error': None}
    if numbering == 'printed':
        found = {}
        for r in conn.execute("SELECT pdf_page, printed_int, printed_inferred, printed_suspect FROM pages "
                              "WHERE book_id=? ORDER BY pdf_page", (db_id,)):
            pn = _printed(r)
            if pn is not None and not r['printed_suspect']:
                found.setdefault(pn, r['pdf_page'])
        if not found:
            res['error'] = 'no_printed_numbers'
            return res
        res['printed_min'], res['printed_max'] = min(found), max(found)
        wanted = sorted(pg for pn, pg in found.items() if first <= pn <= last)
        if not wanted:
            res['error'] = 'printed_range_empty'
            return res
        lo, hi, keep = wanted[0], wanted[-1], set(wanted)
    else:
        lo, hi, keep = first, min(last, total), None
    for r in conn.execute("SELECT p.pdf_page, p.printed_int, p.printed_inferred, p.printed_suspect, p.status, "
                          "p.h1, p.h2, p.h3, COALESCE(NULLIF(p.corrected_text, ''), p.text_raw) AS body "
                          "FROM pages p WHERE p.book_id=? AND p.pdf_page BETWEEN ? AND ? ORDER BY p.pdf_page",
                          (db_id, lo, hi)):
        if keep is not None and r['pdf_page'] not in keep:
            continue
        res['rows'].append({'pdf_page': r['pdf_page'], 'printed_page': _printed(r),
                            'printed_suspect': bool(r['printed_suspect']), 'status': r['status'],
                            'heading': r['h3'] or r['h2'] or r['h1'] or None, 'text': r['body'] or ''})
    return res


def read_sections(conn, db_id):
    """The table of contents of one scanned document: [{'id','seq','level','text','pdf_page'}] in order
    ([] when the pipeline has not produced sections yet)."""
    conn.row_factory = sqlite3.Row
    try:
        _srcs = _toc_sources(conn, int(db_id))
        rows = conn.execute("SELECT id, seq, level, heading_text, pdf_page FROM sections "
                            "WHERE book_id=? AND source IN " + _in(_srcs) + " ORDER BY pdf_page, CASE source WHEN 'pdf_outline' THEN 0 WHEN 'gemini' THEN 1 ELSE 2 END, seq",
                            (int(db_id), *_srcs)).fetchall()
    except sqlite3.OperationalError:
        return []
    return [{'id': r['id'], 'seq': r['seq'], 'level': r['level'] or 1, 'text': r['heading_text'] or '',
             'pdf_page': r['pdf_page']} for r in rows]


# ════════════════════════════════════════════════════════
#  Standalone test runner (demo page + PDF serving) -- not used when registered in the main app
# ════════════════════════════════════════════════════════
_DEMO_HTML = """<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><title>OCR search test</title>
<style>body{font:16px/1.8 system-ui,Tahoma,sans-serif;max-width:900px;margin:2rem auto;padding:0 1rem}
input,select,button{font:inherit;padding:.3rem .6rem}#q{width:50%}.r{border-bottom:1px solid #ddd;padding:.6rem 0}
mark{background:#ffe38a}.m{color:#666;font-size:.85em}.b{background:#eef;border-radius:4px;padding:0 .4em;margin-inline-start:.4em}</style>
<h2>بحث الكتب الممسوحة (اختبار)</h2>
<form id=f><input id=q placeholder="اكتب للبحث" autofocus>
<select id=mode><option value=keyword>كلمات</option><option value=semantic>دلالي</option><option value=hybrid>مدمج</option></select>
<button>بحث</button></form>
<p class=m id=st></p><p><button id=es>تضمين الصفحات</button> <button id=ex>إيقاف</button> <span class=m id=js></span></p>
<div id=out></div>
<script>
const $=id=>document.getElementById(id);
const J=async(u,o)=>(await fetch(u,o)).json();
async function status(){const s=await J('/api/ocr/status');$('st').textContent=s.available?
 `كتب: ${s.books} · صفحات: ${s.pages_done} · مضمّنة: ${s.pages_embedded} · دلالي: ${s.semantic_ready?'جاهز':'غير جاهز'}`:'قاعدة البيانات غير موجودة'}
async function job(){const j=await J('/api/ocr/embed/status');$('js').textContent=j.status+' '+j.done+'/'+j.total+(j.message?' — '+j.message:'');
 if(j.running)setTimeout(job,3000);else status()}
$('es').onclick=async()=>{await J('/api/ocr/embed/start',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});job()};
$('ex').onclick=()=>J('/api/ocr/embed/stop',{method:'POST'});
$('f').onsubmit=async e=>{e.preventDefault();const d=await J('/api/ocr/search',{method:'POST',headers:{'Content-Type':'application/json'},
 body:JSON.stringify({query:$('q').value,mode:$('mode').value})});const o=$('out');o.textContent='';
 if(d.semantic&&d.semantic.requested&&d.semantic.reason){const p=document.createElement('p');p.className='m';p.textContent='الدلالي غير متاح: '+d.semantic.reason;o.append(p)}
 (d.results||[]).forEach(r=>{const x=document.createElement('div');x.className='r';
  const h=document.createElement('div');const a=document.createElement('a');a.target='_blank';a.href='/demo/pdf/'+r.book_id+'#page='+r.pdf_page;
  a.textContent=r.book_title+' — ص '+(r.printed_page??'?')+' (PDF '+r.pdf_page+')';h.append(a);
  const b=document.createElement('span');b.className='b';b.textContent=r.match;h.append(b);x.append(h);
  if(r.path.length){const p=document.createElement('div');p.className='m';p.textContent=r.path.join(' › ');x.append(p)}
  const s=document.createElement('div');s.innerHTML=r.snippet_html;x.append(s);o.append(x)});
 if(!(d.results||[]).length&&!o.children.length)o.textContent='لا نتائج'};
status();
</script></html>"""


def _make_demo_app():
    from flask import Flask, Response, abort, send_file
    app = Flask(__name__)
    app.register_blueprint(ocr_search_bp)

    @app.route('/')
    def index():
        ui = BASE_DIR / 'ocr_test_ui.html'          # temporary full test UI; falls back to the tiny built-in page
        page = ui.read_text(encoding='utf-8') if ui.is_file() else _DEMO_HTML
        resp = Response(page, mimetype='text/html')
        resp.headers['Cache-Control'] = 'no-store'
        return resp

    @app.route('/demo/pdf/<int:book_id>')
    def demo_pdf(book_id):
        conn = connect()
        try:
            r = conn.execute("SELECT file_path, file_name FROM books WHERE id=?", (book_id,)).fetchone()
        finally:
            conn.close()
        path = resolve_pdf(r['file_path'], r['file_name']) if r else None
        if not path:
            abort(404)
        return send_file(path, mimetype='application/pdf', conditional=True)

    @app.route('/demo/pageimg/<int:book_id>/<int:page>')
    def demo_pageimg(book_id, page):
        """Render one PDF page as PNG (needs PyMuPDF). Failures return a plain-text reason the test UI displays."""
        def fail(msg, code):
            return Response(msg, status=code, mimetype='text/plain')
        try:
            import pymupdf as fitz
        except ImportError:
            try:
                import fitz
            except ImportError:
                return fail('PyMuPDF is not installed in the Python environment running this server '
                            '(pip install pymupdf).', 501)
        conn = connect()
        try:
            r = conn.execute("SELECT file_path, file_name FROM books WHERE id=?", (book_id,)).fetchone()
        finally:
            conn.close()
        if not r:
            return fail(f'book {book_id} is not in the OCR database.', 404)
        path = resolve_pdf(r['file_path'], r['file_name'])
        if not path:
            return fail(f"PDF file not found. Stored path: {r['file_path']!r}; file name: {r['file_name']!r}. "
                        f"Set pdf_dirs in ocr_search_config.json or fix books.file_path.", 404)
        dpi = min(max(_to_int(request.args.get('dpi'), 110), 50), 250)
        try:
            with fitz.open(path) as doc:
                if page < 1 or page > doc.page_count:
                    return fail(f'page {page} is out of range (the PDF has {doc.page_count} pages).', 404)
                png = doc[page - 1].get_pixmap(dpi=dpi).tobytes('png')
        except Exception as e:
            return fail(f'could not render the PDF ({type(e).__name__}: {e}).', 500)
        return Response(png, mimetype='image/png', headers={'Cache-Control': 'private, max-age=300'})
    return app


if __name__ == '__main__':
    if '--slim' in sys.argv or '--embed' in sys.argv:
        print('Moved: run  python gemini_ocr_pipeline.py --embed [--rebuild]  or  --slim [file.db]')
        sys.exit(2)
    else:
        import webbrowser                                     # open the test UI by itself once the server is up
        threading.Timer(1.5, lambda: webbrowser.open('http://127.0.0.1:5055/')).start()
        _make_demo_app().run(host='127.0.0.1', port=5055, threaded=True)
