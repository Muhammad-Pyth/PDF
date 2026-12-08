#!/usr/bin/env python3
"""
Gemini OCR Pipeline - scanned PDF books -> SQLite (pages, headings, TOC, printed pages, FTS5),
plus an optional Tesseract pass that stores word positions (word_boxes) for search-hit highlighting,
plus the Embeddings step that builds the semantic-search vectors (vec_pages) the search blueprint queries.

Install:  pip install requests pymupdf sqlite-vec    (+ Tesseract-OCR with ara.traineddata for the word-box pass)
Optional: pip install tkinterdnd2      drag & drop of PDFs / folders onto the queue
          (fallback if it does not load on your system: pip install windnd)
Run:      python gemini_ocr_pipeline.py
Headless (uses the saved settings in ocr_pipeline_config.json):
          python gemini_ocr_pipeline.py --embed [--rebuild]     embeddings run (resumable)
          python gemini_ocr_pipeline.py --slim [file.db]        one-time shrink of an existing database
          python gemini_ocr_pipeline.py --renormalize file.db
          python gemini_ocr_pipeline.py --status [file.db]      full OCR / Tesseract / Embed status of every book

Design notes
- The raw OCR text is an index layer only; the PDF page stays the authority.
- Resumable: pages already 'done' are skipped (books are identified by file hash).
- The queue is processed TOP TO BOTTOM (use Move up / Move down, or drag-and-drop order, to arrange it).
- Headings (h1..h3) on each page = the state in effect at the END of that page.
  Precedence: PDF outline > table of contents (set 'TOC pages' per book) > model-detected headings.
- Shared index/TOC volume (multi-volume books): queue the index volume as its own item with Kind = Index
  ('TOC pages' = the pages holding the entries, blank = whole PDF; 'Vol map' = optional printed-page ranges per
  volume, e.g. 1-320:1, 321-650:2). In every content volume set 'TOC from' to that item and fill its Volume
  number. The entries are stored against the index volume with a volume number (read from the index by Gemini,
  or taken from the Vol map) and each content volume resolves only ITS entries against ITS pages. Volumes that are
  not processed yet simply wait; they resolve when they are processed, whichever order the queue runs in.
  A TOC inside the book's own PDF ('TOC pages' on a content volume) works exactly as before and takes precedence.
  The index volume itself is stored as a normal, searchable book (kind 'index') that gets no heading context.
- Tesseract pass: Gemini text decides WHETHER a page matches a search; Tesseract word boxes only say
  WHERE the words sit on the page. Runs in a process pool, independent of the Gemini quota, resumable.
- Embeddings: vec_pages (sqlite-vec, float32) is the ONLY copy of the vectors; vec_pages_bin (1-bit) is the
  shortlist index and is rebuilt from it with no API calls; page_embeddings is slim bookkeeping (page, model,
  dim, text hash) used to resume. The search blueprint only READS these tables.
"""
import os
import sys
import re
import json
import time
import queue
import sqlite3
import hashlib
import difflib
import base64
import threading
import traceback
import concurrent.futures
from collections import Counter, defaultdict
from datetime import datetime

import requests
import fitz  # PyMuPDF
try:
    import sqlite_vec                       # pip install sqlite-vec (needed by the Embeddings step only)
    VEC_OK = True
except ImportError:
    sqlite_vec, VEC_OK = None, False
import tkinter as tk
from tkinter import ttk, filedialog, messagebox, simpledialog, scrolledtext
import tkinter.font as tkfont
import ctypes
from types import SimpleNamespace

try:                                        # optional drag & drop (pip install tkinterdnd2)
    from tkinterdnd2 import TkinterDnD, DND_FILES
except Exception:
    TkinterDnD = DND_FILES = None
try:                                        # optional fallback (pip install windnd, Windows only)
    import windnd
except Exception:
    windnd = None

import ocr_wordboxes as owb

APP_DIR = os.path.dirname(os.path.abspath(__file__))
CFG_PATH = os.path.join(APP_DIR, "ocr_pipeline_config.json")
DEFAULT_URL = "https://generativelanguage.googleapis.com/v1beta"

# The model list lives in ocr_pipeline_config.json under "models" (created from this default the first time).
# order = the model's position in the Model dropdown and in Rotate (1 = first); the place of the entry in the file
# does not matter. Entries without a valid order go after the numbered ones, in file order.
# status "Enable" = the model shows in the Model dropdown (and takes part in Rotate); "Disable" = hidden.
# thinking = the lowest thinking level the model accepts; picking the model fills the Thinking field with it.
DEFAULT_MODELS = [
    {"name": "3.5 Flash-Lite", "endpoint": "gemini-3.5-flash-lite", "thinking": "MINIMAL", "status": "Enable", "order": "1"},
    {"name": "3.5 Flash", "endpoint": "gemini-3.5-flash", "thinking": "MINIMAL", "status": "Enable", "order": "2"},
    {"name": "3.7 Flash", "endpoint": "gemini-3.7-flash", "thinking": "LOW", "status": "Enable", "order": "3"},
    {"name": "3.6 Flash", "endpoint": "gemini-3.6-flash", "thinking": "MINIMAL", "status": "Enable", "order": "4"},
    {"name": "3.8 Flash", "endpoint": "gemini-3.8-flash", "thinking": "LOW", "status": "Enable", "order": "5"},
    {"name": "4 Hydrogen", "endpoint": "gemini-4-hydrogen", "thinking": "LOW", "status": "Enable", "order": "6"},
    {"name": "3.1 Flash-Lite", "endpoint": "gemini-3.1-flash-lite", "thinking": "MINIMAL", "status": "Enable", "order": "7"},
    {"name": "3 Flash Preview", "endpoint": "gemini-3-flash-preview", "thinking": "MINIMAL", "status": "Enable", "order": "8"},
    {"name": "Gemma 4", "endpoint": "gemma-4-31b-it", "thinking": "MINIMAL", "status": "Enable", "order": "9"},
]


def model_enabled(m):
    return str(m.get("status", "Enable")).strip().lower() not in ("disable", "disabled", "false", "no", "off", "0")


def _model_order(m):
    """The model's "order" number, or None when missing / not a number."""
    try:
        return int(str(m.get("order")).strip())
    except (TypeError, ValueError):
        return None


def load_model_list():
    """The "models" block of the config file, sorted by each entry's "order" number (not by its place in the file).
    Created from DEFAULT_MODELS when missing; an older list without any "order" is numbered once, in the default order."""
    try:
        with open(CFG_PATH, encoding="utf-8") as f:
            data = json.load(f)
        if not isinstance(data, dict):
            data = {}
    except (OSError, ValueError):
        data = {}
    raw = data.get("models")
    changed = False
    if not (isinstance(raw, list) and any(isinstance(m, dict) and m.get("endpoint") for m in raw)):
        raw = [dict(m) for m in DEFAULT_MODELS]
        data["models"] = raw
        changed = True
    entries = [m for m in raw if isinstance(m, dict) and str(m.get("endpoint") or "").strip()]
    if entries and all(_model_order(m) is None for m in entries):       # one-time numbering of an older list
        default_pos = {m["endpoint"]: m["order"] for m in DEFAULT_MODELS}
        extra = len(DEFAULT_MODELS)
        for m in entries:
            ep = str(m["endpoint"]).strip().replace("models/", "")
            if ep in default_pos:
                m["order"] = default_pos[ep]
            else:
                extra += 1
                m["order"] = str(extra)
        changed = True
    if changed:
        try:
            with open(CFG_PATH, "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False, indent=2)
        except OSError:
            pass
    entries.sort(key=lambda m: (_model_order(m) is None, _model_order(m) or 0))      # stable: ties keep file order
    known = {m["endpoint"]: m["thinking"] for m in DEFAULT_MODELS}
    out = []
    for m in entries:
        ep = str(m["endpoint"]).strip().replace("models/", "")
        out.append({"name": str(m.get("name") or ep), "endpoint": ep,
                    "thinking": str(m.get("thinking") or known.get(ep) or ""),
                    "status": m.get("status", "Enable"), "order": m.get("order")})
    return out


class _ModelError(Exception):
    """This model failed this request (Rotate is on): try the next model."""


class ModelRotator:
    """Shared by all workers: which listed model the next request uses. A failing model hands over to the next
    one; after the last model the list starts again from the first."""

    def __init__(self, models, start=None):
        self.models = models
        self.lock = threading.Lock()
        self.i = next((k for k, m in enumerate(models) if m["endpoint"] == start), 0)

    def current(self):
        with self.lock:
            return self.i, self.models[self.i]

    def advance(self, i):
        """Moves on from model i (unless another worker already did); returns the model now in use."""
        with self.lock:
            if self.i == i:
                self.i = (i + 1) % len(self.models)
            return self.models[self.i]

PROMPT_REV = 3  # bump to replace a saved prompt in the config file
VEC_CHUNK = 64   # sqlite-vec chunk_size (multiple of 8): it reserves whole chunks PER BOOK, so keep it small

DEFAULT_PROMPT = """You are transcribing ONE page of a classical Arabic book from a scanned image.
Return JSON with these fields:
- "text": the full page transcribed exactly as printed, in reading order. Keep all diacritics (tashkeel), punctuation, Quranic marks and line breaks. Keep headings inside the text too. Put footnotes at the end, separated by a line containing only "---". Never correct, modernize, complete, translate or re-spell anything, even if it looks like an error. If you cannot read a word with confidence, write [?] instead of guessing: a wrong guess is worse than [?]. This includes decorative or calligraphic title lettering you cannot read reliably.
- "headings": chapter/section headings that appear on this page, in order, each as {"text": exact heading text, "level": 1, 2 or 3}. Cover, title, copyright and dedication pages have NO headings: return an empty list for them. Level 1 = كتاب, part titles and front-matter titles (مقدمة, تقديم, فهرس المحتويات); level 2 = باب; level 3 = فصل, مسألة or other minor headings. A title printed in the body of the page counts as a heading, whether it stands on its own line or runs inline with the text. Never invent headings. A title printed in the top or bottom margin of the page, beside the page number (often in a decorative frame, switching sides between right and left pages), is a running header and is NOT a heading. This covers the book title, the author name AND the current chapter or section title (for example مقدمة or الفصل الأول repeated at the top of several pages), even if it starts with كتاب or فصل. Use an empty list if there are none.
- "printed_page": the page number printed in the header or footer margin, exactly as printed, or null if none is visible. Ignore footnote numbers, bracketed series numbers and ISBN/catalog numbers.
Output JSON only."""

TOC_PROMPT = """You are reading ONE page of the table of contents (فهرس) of a classical Arabic book from a scanned image.
Return JSON with these fields:
- "text": the page transcribed exactly as printed (keep diacritics; never correct or complete anything; write [?] for any word you cannot read with confidence).
- "entries": every contents entry on this page, in order, each as {"title": exact title without dot leaders and without the page number, "level": 1, 2 or 3, "printed_page": the page number at the end of the line as printed, or null}. Infer the level from indentation, numbering and typography: 1 = كتاب, part or major division; 2 = باب; 3 = فصل, مسألة or other sub-entry. Do not skip or invent entries.
- "printed_page": the page number printed in this page's own margin, or null.
Output JSON only."""

TOC_PROMPT_INDEX = """You are reading ONE page of a combined table of contents / index (فهرس) that covers SEVERAL volumes of one classical Arabic book, from a scanned image.
Return JSON with these fields:
- "text": the page transcribed exactly as printed (keep diacritics; never correct or complete anything; write [?] for any word you cannot read with confidence).
- "entries": every contents entry on this page, in order, each as {"title": exact title without dot leaders and without the page number, "level": 1, 2 or 3, "printed_page": the page number as printed (the page number only, without the volume), or null, "volume": the volume number this entry belongs to, or null}. Infer the level from indentation, numbering and typography: 1 = كتاب, part or major division; 2 = باب; 3 = فصل, مسألة or other sub-entry. Do not skip or invent entries.
  The volume comes from what is printed: a volume heading on this page (e.g. الجزء الثاني) applies to the entries below it until the next volume heading. If an entry shows a pair of numbers joined by a slash or colon (e.g. 290/1 or ٢/٥), one number is the volume and the other is the page. @@PAIR@@ Write the volume as an integer in Western digits. If you cannot tell the volume, use null: never guess.
- "printed_page": the page number printed in this page's own margin, or null.
Output JSON only."""

PAIR_ORDERS = ("auto", "vol", "page")
PAIR_TEXT = {
    "auto": ("Decide which number is the volume from the whole page and from consistency: the volume is the small "
             "number, it never decreases from one entry to the next down the index and stays the same for many "
             "entries, while the page number varies and starts again from a low value whenever the volume goes "
             "up. Apply the same decision to every entry."),
    "vol": ("In this index the pair is always volume then page in Arabic reading order: the volume is the number "
            "on the RIGHT of the slash (read first) and the page is the number on the LEFT."),
    "page": ("In this index the pair is always page then volume in Arabic reading order: the page is the number "
             "on the RIGHT of the slash (read first) and the volume is the number on the LEFT."),
}


def norm_pair(v):
    v = str(v or "").strip().lower()
    return v if v in PAIR_ORDERS else "auto"


def index_prompt(pair):
    return TOC_PROMPT_INDEX.replace("@@PAIR@@", PAIR_TEXT[norm_pair(pair)])


RESPONSE_SCHEMA = {
    "type": "OBJECT",
    "properties": {
        "text": {"type": "STRING"},
        "headings": {
            "type": "ARRAY",
            "items": {
                "type": "OBJECT",
                "properties": {"text": {"type": "STRING"}, "level": {"type": "INTEGER"}},
                "required": ["text", "level"],
            },
        },
        "printed_page": {"type": "STRING", "nullable": True},
    },
    "required": ["text", "headings"],
}

RESPONSE_SCHEMA_TOC = {
    "type": "OBJECT",
    "properties": {
        "text": {"type": "STRING"},
        "entries": {
            "type": "ARRAY",
            "items": {
                "type": "OBJECT",
                "properties": {"title": {"type": "STRING"}, "level": {"type": "INTEGER"},
                               "printed_page": {"type": "STRING", "nullable": True}},
                "required": ["title", "level"],
            },
        },
        "printed_page": {"type": "STRING", "nullable": True},
    },
    "required": ["text", "entries"],
}

RESPONSE_SCHEMA_INDEX = {
    "type": "OBJECT",
    "properties": {
        "text": {"type": "STRING"},
        "entries": {
            "type": "ARRAY",
            "items": {
                "type": "OBJECT",
                "properties": {"title": {"type": "STRING"}, "level": {"type": "INTEGER"},
                               "printed_page": {"type": "STRING", "nullable": True},
                               "volume": {"type": "STRING", "nullable": True}},
                "required": ["title", "level"],
            },
        },
        "printed_page": {"type": "STRING", "nullable": True},
    },
    "required": ["text", "entries"],
}

SAFETY = [{"category": c, "threshold": "BLOCK_NONE"} for c in (
    "HARM_CATEGORY_HARASSMENT", "HARM_CATEGORY_HATE_SPEECH",
    "HARM_CATEGORY_SEXUALLY_EXPLICIT", "HARM_CATEGORY_DANGEROUS_CONTENT")]

# ----------------------------------------------------------------------------
# Normalization (apply the SAME function to queries in the search app)
# ----------------------------------------------------------------------------
_DIGITS = str.maketrans("٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹", "01234567890123456789")
NORMALIZER_ID = "app-v1"
# Mirror of app.py normalize_arabic() - the query side of the main app. Keep identical, so that
# queries typed in the app match text_norm here. Two deliberate additions: whitespace is collapsed
# (so trigram search works across line breaks) and Quranic annotation marks are stripped.
_DIGIT_MAP = {**{0x0660 + i: 0x30 + i for i in range(10)}, **{0x06F0 + i: 0x30 + i for i in range(10)}}


def is_book_title(h, title):
    """True if heading h is just the book's own name (running header misread as a heading; tolerant of OCR slips)."""
    import difflib
    def core(x):
        x = normalize(x).replace("\u0651", "")
        x = re.sub(r"\b(كتاب|المجلد|الجزء|المجلد|الاول|الثاني|الثالث|الرابع|الخامس|السادس|السابع|الثامن|التاسع|العاشر)\b", " ", x)
        return re.sub(r"\s+", " ", x).strip()
    a, b = core(h), core(title)
    return bool(a and b) and difflib.SequenceMatcher(None, a, b).ratio() >= 0.8


def normalize(s):
    if not s:
        return ""
    s = str(s).translate(_DIGIT_MAP)
    s = re.sub("[\u064B-\u065F\u0670\u0640]", "", s)
    s = re.sub("[\u0622\u0623\u0625]", "\u0627", s)
    s = s.replace("\u0649", "\u064A")
    s = re.sub("[\u200B-\u200F\u202A-\u202E\uFEFF]", "", s)
    s = re.sub("[:\\.،؛؟!()\\[\\]«»]", "", s)
    s = re.sub("[\u0610-\u061A\u06D6-\u06ED]", "", s)   # addition: Quranic annotation marks
    return re.sub(r"\s+", " ", s).strip()


def parse_int(s):
    if not s:
        return None
    m = re.search(r"\d+", normalize(str(s)))
    return int(m.group()) if m else None


def match_norm(s):
    """normalize() plus punctuation removal - used to compare TOC titles with page lines."""
    return re.sub(r"\s+", " ", re.sub(r"[^\w\s]", " ", normalize(s))).strip()


def parse_range(s):
    s = (s or "").strip().translate(_DIGITS)
    if not s:
        return None
    m = re.fullmatch(r"(\d+)\s*[-\u2013]\s*(\d+)|(\d+)", s)
    if not m:
        raise ValueError(f"bad page range: {s!r}")
    a = int(m.group(1) or m.group(3))
    b = int(m.group(2) or m.group(3))
    if b < a:
        raise ValueError(f"bad page range: {s!r}")
    return a, b


def parse_volmap(s):
    """'1-320:1, 321-650:2' -> [(1, 320, 1), (321, 650, 2)]: printed-page range -> volume number."""
    out = []
    for part in re.split(r"[;,\u060C\n]+", (s or "").translate(_DIGITS)):
        part = part.strip()
        if not part:
            continue
        m = re.fullmatch(r"(\d+)\s*[-\u2013]\s*(\d+)\s*[:=]\s*(\d+)", part)
        if not m:
            raise ValueError(f"bad volume map entry: {part!r} (use e.g. 1-320:1, 321-650:2)")
        a, b, v = (int(x) for x in m.groups())
        if b < a:
            raise ValueError(f"bad volume map entry: {part!r}")
        out.append((a, b, v))
    return out


def entry_volume(vol, printed_int, vmap):
    """Volume of an index entry: the one read from the index when present, else looked up in the volume map."""
    if vol is not None:
        return vol
    if printed_int is not None:
        for a, b, v in vmap:
            if a <= printed_int <= b:
                return v
    return None


def natural_key(path):
    return [int(t) if t.isdigit() else t.lower() for t in re.split(r"(\d+)", os.path.basename(path))]


def title_score(tn, lines):
    """Best fuzzy match (0..1) of a normalized title against single lines / wrapped line pairs."""
    if not tn:
        return 0.0
    best = 0.0
    for i, ln in enumerate(lines):
        for cand in (ln, f"{ln} {lines[i + 1]}" if i + 1 < len(lines) else None):
            if not cand:
                continue
            if tn in cand and len(cand) <= 2 * len(tn) + 10:
                s = 1.0
            else:
                s = difflib.SequenceMatcher(None, tn, cand).ratio()
            best = max(best, s)
    return best


def now():
    return datetime.now().isoformat(timespec="seconds")


_HASH_CACHE = {}


def sha256_file(path):
    try:
        st = os.stat(path)
        ck = (os.path.abspath(path), st.st_size, st.st_mtime_ns)
    except OSError:
        ck = None
    if ck and ck in _HASH_CACHE:
        return _HASH_CACHE[ck]
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    if ck:
        _HASH_CACHE[ck] = h.hexdigest()
    return h.hexdigest()


# ----------------------------------------------------------------------------
# Database
# ----------------------------------------------------------------------------
SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS books(
  id INTEGER PRIMARY KEY,
  title TEXT, author TEXT, volume TEXT,
  file_name TEXT, file_path TEXT, file_hash TEXT UNIQUE,
  total_pages INTEGER, has_outline INTEGER DEFAULT 0, page_offset INTEGER,
  kind TEXT DEFAULT 'book', category TEXT,
  ocr_model TEXT, prompt_version TEXT, created_at TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS pages(
  id INTEGER PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  pdf_page INTEGER NOT NULL, pdf_label TEXT,
  printed_page TEXT, printed_int INTEGER, printed_inferred INTEGER, printed_suspect INTEGER DEFAULT 0,
  text_raw TEXT, text_norm TEXT, corrected_text TEXT,
  h1 TEXT, h2 TEXT, h3 TEXT,
  status TEXT DEFAULT 'pending', error TEXT, finish_reason TEXT,
  ocr_model TEXT, tokens_in INTEGER, tokens_out INTEGER, raw_response TEXT, ocr_at TEXT,
  UNIQUE(book_id, pdf_page));
CREATE INDEX IF NOT EXISTS idx_pages_status ON pages(book_id, status);
CREATE TABLE IF NOT EXISTS sections(
  id INTEGER PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  pdf_page INTEGER NOT NULL, seq INTEGER NOT NULL, level INTEGER,
  heading_text TEXT, heading_norm TEXT, source TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_sections_book ON sections(book_id, pdf_page, seq);
CREATE TABLE IF NOT EXISTS toc_entries(
  id INTEGER PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL, level INTEGER, title TEXT, title_norm TEXT,
  printed_page TEXT, printed_int INTEGER, src_pdf_page INTEGER,
  pdf_page INTEGER, matched INTEGER DEFAULT 0, score REAL);
CREATE INDEX IF NOT EXISTS idx_toc_book ON toc_entries(book_id, src_pdf_page, seq);
CREATE TABLE IF NOT EXISTS page_embeddings(
  page_id INTEGER PRIMARY KEY REFERENCES pages(id) ON DELETE CASCADE,
  book_id INTEGER NOT NULL, model TEXT NOT NULL, dim INTEGER NOT NULL,
  text_hash TEXT, embedded_at TEXT);
CREATE INDEX IF NOT EXISTS idx_pe_book ON page_embeddings(book_id);
CREATE TABLE IF NOT EXISTS ocr_log(
  id INTEGER PRIMARY KEY, ts TEXT, book_id INTEGER, pdf_page INTEGER, level TEXT, message TEXT);
"""


KINDS = ("book", "article", "index")


def norm_kind(v):
    """Queue/config value -> 'book', 'article' or 'index' (anything else, including a missing key, means 'book')."""
    v = str(v or "").strip().lower()
    return v if v in KINDS else "book"


def ensure_kind_column(db):
    """Older databases have no books.kind: add it once (existing rows become 'book'). Safe to call repeatedly."""
    cols = [r[1] for r in db.execute("PRAGMA table_info(books)")]
    if "kind" not in cols:
        db.execute("ALTER TABLE books ADD COLUMN kind TEXT DEFAULT 'book'")
    db.execute("UPDATE books SET kind='book' WHERE kind IS NULL OR kind NOT IN ('book','article','index')")


def ensure_category_column(db):
    """Older databases have no books.category (the subject, e.g. الفقه): add it once. Safe to call repeatedly."""
    cols = [r[1] for r in db.execute("PRAGMA table_info(books)")]
    if "category" not in cols:
        db.execute("ALTER TABLE books ADD COLUMN category TEXT")


def drop_running_headers(db, bid):
    """Safety net, no API calls: removes AI-read headings that are really the title printed in the page margin.
    A heading is removed when (1) the same heading text was already listed earlier in the book, and (2) on its own
    page that text appears in the first two lines of the page text (the margin line) and only once on
    the page (a real heading shows up a second time in the body). This does not depend on the order of headings, on their levels, or on how far apart the repeats are.
    Second check, for pages whose margin line was not transcribed: a heading equal to the one still active at its
    level or above (no different heading of that level or higher in between) is a repeat too.
    The first occurrence is always kept. -> number of headings removed."""
    pages = {}
    for pg, txt in db.execute("SELECT pdf_page, text_raw FROM pages WHERE book_id=?", (bid,)):
        lines = [l for l in (txt or "").split("\n") if l.strip()]
        pages[pg] = (normalize(" ".join(lines[:2])), normalize(" ".join(lines)))
    seen, active, drop = set(), [None, None, None], []
    for sid, pg, lvl, txt in db.execute("SELECT id, pdf_page, level, heading_text FROM sections WHERE book_id=? "
                                        "AND source='gemini' ORDER BY pdf_page, seq", (bid,)).fetchall():
        key = normalize(txt or "")
        if not key:
            continue
        top, full = pages.get(pg, ("", ""))
        is_repeat = key in seen and key in top and full.count(key) < 2
        if is_repeat or key in active:
            drop.append(sid)
            continue
        seen.add(key)
        lvl = min(max(int(lvl or 3), 1), 3)
        active[lvl - 1] = key
        for j in range(lvl, 3):
            active[j] = None
    for sid in drop:
        db.execute("DELETE FROM sections WHERE id=?", (sid,))
    return len(drop)


def ensure_toc_columns(db):
    """Shared index/TOC volumes: books.toc_book_id (the index volume a content volume takes its TOC from) and
    toc_entries.vol (the volume an index entry belongs to). Added once to older databases; safe to repeat."""
    cols = [r[1] for r in db.execute("PRAGMA table_info(books)")]
    if "toc_book_id" not in cols:
        db.execute("ALTER TABLE books ADD COLUMN toc_book_id INTEGER")
    cols = [r[1] for r in db.execute("PRAGMA table_info(toc_entries)")]
    if "vol" not in cols:
        db.execute("ALTER TABLE toc_entries ADD COLUMN vol INTEGER")


def fts_sql(name, extra=""):
    return f"""
CREATE VIRTUAL TABLE IF NOT EXISTS {name} USING fts5(text_norm, content='pages', content_rowid='id'{extra});
CREATE TRIGGER IF NOT EXISTS {name}_ai AFTER INSERT ON pages BEGIN
  INSERT INTO {name}(rowid, text_norm) VALUES (new.id, new.text_norm); END;
CREATE TRIGGER IF NOT EXISTS {name}_ad AFTER DELETE ON pages BEGIN
  INSERT INTO {name}({name}, rowid, text_norm) VALUES ('delete', old.id, old.text_norm); END;
CREATE TRIGGER IF NOT EXISTS {name}_au AFTER UPDATE OF text_norm ON pages BEGIN
  INSERT INTO {name}({name}, rowid, text_norm) VALUES ('delete', old.id, old.text_norm);
  INSERT INTO {name}(rowid, text_norm) VALUES (new.id, new.text_norm); END;
"""


# Bookmarks a scanner named after its page images (e.g. 2L_001_doc2004053008..., IMG_0012.jpg): not real headings.
SCAN_NAME_RE = re.compile(r"^\s*\d*[A-Za-z]?_\d+_|doc\d{6,}|^\s*(img|scan)[_-]?\d+|\.(jpe?g|png|tiff?)\s*$", re.I)


def open_db(path):
    db = sqlite3.connect(path)
    db.execute("PRAGMA foreign_keys=ON")
    db.execute("PRAGMA journal_mode=WAL")
    db.executescript(SCHEMA_SQL)
    ensure_kind_column(db)
    ensure_category_column(db)
    ensure_toc_columns(db)
    owb.ensure_schema(db)
    warnings = []
    for name, extra in (("pages_fts", ""), ("pages_tri", ", tokenize='trigram'")):
        try:
            db.executescript(fts_sql(name, extra))
        except sqlite3.OperationalError as e:
            warnings.append(f"Could not create {name}: {e} (SQLite {sqlite3.sqlite_version}; trigram needs 3.34+)")
    db.execute("INSERT OR IGNORE INTO meta(key,value) VALUES('schema_version','1')")
    if not db.execute("SELECT 1 FROM pages LIMIT 1").fetchone():      # brand-new DB: already current
        db.execute("INSERT OR IGNORE INTO meta(key,value) VALUES('normalizer',?)", (NORMALIZER_ID,))
    db.commit()
    return db, warnings


def list_db_books(path):
    """[(id, title, author, volume, kind, pages)] for every book stored in the database."""
    db, _ = open_db(path)
    try:
        return db.execute("SELECT b.id, b.title, b.author, b.volume, b.kind, "
                          "(SELECT COUNT(*) FROM pages p WHERE p.book_id=b.id) "
                          "FROM books b ORDER BY b.id").fetchall()
    finally:
        db.close()


def delete_books_from_db(path, ids):
    """Erases the given books and everything stored for them (pages and text, headings, contents entries, word
    boxes, embeddings and search vectors). Cannot be undone. -> number of books removed."""
    db, _ = open_vec_db(path) if VEC_OK else open_db(path)
    try:
        if not VEC_OK:
            for bid in ids:
                if db.execute("SELECT 1 FROM page_embeddings WHERE book_id=? LIMIT 1", (bid,)).fetchone():
                    raise sqlite3.OperationalError("sqlite-vec is required to erase the search vectors "
                                                   "(pip install sqlite-vec); nothing was deleted")
        for bid in ids:
            pids = [(r[0],) for r in db.execute("SELECT id FROM pages WHERE book_id=?", (bid,))]
            if pids and VEC_OK:
                for t in ("vec_pages", "vec_pages_bin"):
                    try:
                        db.executemany(f"DELETE FROM {t} WHERE rowid=?", pids)
                    except sqlite3.OperationalError:
                        pass                               # table not created yet
            for t in ("page_embeddings", "sections", "toc_entries", "word_boxes", "ocr_log", "pages"):
                db.execute(f"DELETE FROM {t} WHERE book_id=?", (bid,))
            db.execute("DELETE FROM meta WHERE key LIKE ? OR key IN (?,?)",
                       (f"toc:{bid}:%", f"volmap:{bid}", f"tocpair:{bid}"))
            db.execute("UPDATE books SET toc_book_id=NULL WHERE toc_book_id=?", (bid,))
            db.execute("DELETE FROM books WHERE id=?", (bid,))
        db.commit()
        return len(ids)
    finally:
        db.close()


def clean_book_title_headings(path):
    """One-off: delete model-read headings that are just the book's own name (running header misread as a heading),
    then rebuild the heading context (h1..h3) of the affected books. No API calls."""
    db, _ = open_db(path)
    removed = 0
    touched = set()
    for bid, title in db.execute("SELECT id, title FROM books").fetchall():
        for sid, txt in db.execute("SELECT id, heading_text FROM sections WHERE book_id=? AND source='gemini'",
                                   (bid,)).fetchall():
            if is_book_title(txt, title or ""):
                db.execute("DELETE FROM sections WHERE id=?", (sid,))
                removed += 1
                touched.add(bid)
    for bid in touched:
        has = lambda s: db.execute("SELECT 1 FROM sections WHERE book_id=? AND source=? LIMIT 1", (bid, s)).fetchone()
        src = "pdf_outline" if has("pdf_outline") else "toc" if has("toc") else "gemini"
        by_page = defaultdict(list)
        for pg, lvl, txt in db.execute("SELECT pdf_page, level, heading_text FROM sections WHERE book_id=? AND source=? "
                                       "ORDER BY pdf_page, seq", (bid, src)):
            by_page[pg].append((lvl, txt))
        state = [None, None, None]
        for (pg,) in db.execute("SELECT pdf_page FROM pages WHERE book_id=? ORDER BY pdf_page", (bid,)).fetchall():
            for lvl, txt in by_page.get(pg, []):
                state[lvl - 1] = txt
                for j in range(lvl, 3):
                    state[j] = None
            db.execute("UPDATE pages SET h1=?,h2=?,h3=? WHERE book_id=? AND pdf_page=?", (*state, bid, pg))
    db.commit()
    return removed


def purge_book(db, bid):
    """Erases everything stored for one book (pages, headings, contents matches, word boxes, search vectors)
    so it is processed exactly like a new book. The book's own row is kept."""
    ids = [r[0] for r in db.execute("SELECT id FROM pages WHERE book_id=?", (bid,))]
    if ids and VEC_OK:
        try:
            db.enable_load_extension(True)
            sqlite_vec.load(db)
            db.enable_load_extension(False)
            for t in ("vec_pages", "vec_pages_bin"):
                try:
                    db.executemany(f"DELETE FROM {t} WHERE rowid=?", [(i,) for i in ids])
                except sqlite3.OperationalError:
                    pass                                   # table not created yet
        except Exception:
            pass
    for t in ("page_embeddings", "sections", "toc_entries", "word_boxes", "pages"):
        db.execute(f"DELETE FROM {t} WHERE book_id=?", (bid,))
    db.execute("DELETE FROM meta WHERE key LIKE ?", (f"toc:{bid}:%",))
    db.execute("UPDATE books SET has_outline=0 WHERE id=?", (bid,))
    db.commit()


def renormalize_db(path):
    """Recompute every search-text column from the stored raw OCR (no API calls) and rebuild the FTS indexes.
    (Tesseract word boxes need nothing: only the raw word is stored and it is normalized on load.)"""
    db, _ = open_db(path)
    try:
        rows = db.execute("SELECT id, text_raw FROM pages WHERE text_raw IS NOT NULL").fetchall()
        for pid, raw in rows:
            db.execute("UPDATE pages SET text_norm=? WHERE id=?", (normalize(raw), pid))
        for sid, t in db.execute("SELECT id, heading_text FROM sections").fetchall():
            db.execute("UPDATE sections SET heading_norm=? WHERE id=?", (normalize(t), sid))
        for eid, t in db.execute("SELECT id, title FROM toc_entries").fetchall():
            db.execute("UPDATE toc_entries SET title_norm=? WHERE id=?", (match_norm(t), eid))
        for name in ("pages_fts", "pages_tri"):
            try:
                db.execute(f"INSERT INTO {name}({name}) VALUES('rebuild')")
            except sqlite3.OperationalError:
                pass
        db.execute("INSERT OR REPLACE INTO meta(key,value) VALUES('normalizer',?)", (NORMALIZER_ID,))
        db.commit()
        return len(rows)
    finally:
        db.close()


def ensure_book(db, it, path, n):
    """Book row id for this PDF (by file hash). Creates a minimal row if the Gemini pass never ran."""
    fhash = sha256_file(path)
    row = db.execute("SELECT id FROM books WHERE file_hash=?", (fhash,)).fetchone()
    if row:
        # kind is deliberately not touched here: it is set by the Gemini pass (from the queue / Edit metadata)
        db.execute("UPDATE books SET file_path=?, total_pages=? WHERE id=?", (path, n, row[0]))
        return row[0]
    return db.execute(
        "INSERT INTO books(title,author,volume,kind,category,file_name,file_path,file_hash,total_pages,created_at,updated_at)"
        " VALUES(?,?,?,?,?,?,?,?,?,?,?)",
        (it["title"], it["author"], it["volume"], norm_kind(it.get("kind")), it.get("category") or "",
         os.path.basename(path), path, fhash, n, now(), now())).lastrowid


# ----------------------------------------------------------------------------
# Gemini REST client
# ----------------------------------------------------------------------------
# first / last lines of a sub-step: shown in blue in the log window
_MARK_RE = re.compile(
    r"(?:\[(?:Tesseract|Embeddings)\] )?(?:Opening |Starting the |tesseract v|Run finished|Session: |"
    r"'.*': \d+ pages, \d+ already (?:done|have boxes), \d+ to process|\d+ page\(s\) to embed|"
    r"'.*': \d+ pages stored|done: \d+ page)")


class FatalError(Exception):
    """Bad key / model / URL - stop the whole run."""


class QuotaExhausted(Exception):
    """Rate or daily quota exhausted - stop and resume later."""


class PageError(Exception):
    """This page failed; record it and continue."""

    def __init__(self, msg, finish=None):
        super().__init__(msg)
        self.finish = finish


_GATE_LOCK = threading.Lock()
_GATE = {"until": 0.0}          # shared back-off: after a 429 every worker waits


def thinking_config(cfg):
    """generationConfig.thinkingConfig for the chosen setting, or None (= model default).
    Setting: '' (default), off, minimal, low, medium, high, or a token budget (2.5 models)."""
    v = str(cfg.get("think") or "").strip().lower()
    if not v or v in ("default", "auto"):
        return None
    model = (cfg.get("model") or "").lower()
    if model.startswith("gemma"):                 # Gemma 4: only on/off - "minimal" = off, "high" = on
        return {"thinkingLevel": "minimal" if v in ("off", "0", "minimal", "low") else "high"}
    if "gemini-4" in model:                       # Gemini 4: LOW is the lowest level ("minimal" / budgets are refused)
        lv = {"off": "low", "0": "low", "minimal": "low"}.get(v, v)
        return {"thinkingLevel": lv} if lv in ("low", "medium", "high", "xhigh") else None
    if "gemini-3" in model:                       # Gemini 3: thinkingLevel
        lv = {"off": "minimal", "0": "minimal"}.get(v, v)
        if lv == "minimal" and any(k in model for k in ("gemini-3.8", "gemini-3.7")):
            lv = "low"                            # these have no MINIMAL
        return {"thinkingLevel": lv} if lv in ("minimal", "low", "medium", "high") else None
    budget = {"off": 0, "minimal": 0, "low": 1024, "medium": 8192, "high": 24576}.get(v)
    if budget is None:                            # 2.5 and others: thinkingBudget
        try:
            budget = int(v)
        except ValueError:
            return None
    return {"thinkingBudget": budget}


def _bad_output(data):
    """True when a 200 reply holds no usable answer (empty / broken JSON): a model-side problem."""
    if (data.get("promptFeedback") or {}).get("blockReason"):
        return False                              # blocked content belongs to the page, not the model
    cands = data.get("candidates") or []
    if not cands or cands[0].get("finishReason") == "RECITATION":
        return False
    parts = (cands[0].get("content") or {}).get("parts") or []
    txt = "".join(p.get("text", "") for p in parts if not p.get("thought"))
    if not txt:
        return True
    try:
        json.loads(txt)
    except ValueError:
        return True
    return False


def call_gemini(cfg, img_b64, stop, log, prompt=None, schema=None):
    """One request. With Rotate on (cfg["rotator"]) a model that fails hands the request straight to the next
    model; when every listed model has failed on it, the page fails like any other failed page."""
    rot = cfg.get("rotator")
    if not rot:
        return _call_gemini_one(cfg, img_b64, stop, log, prompt, schema)
    last = ""
    for _ in range(len(rot.models)):
        i, m = rot.current()
        c = dict(cfg, model=m["endpoint"], think=m["thinking"])
        try:
            data = _call_gemini_one(c, img_b64, stop, log, prompt, schema, rotate=True)
        except _ModelError as e:
            last = f"{m['endpoint']}: {e}"
            log(f"{last[:160]} - switching to {rot.advance(i)['endpoint']}", "WARN")
            continue
        data["_model"] = m["endpoint"]
        return data
    raise PageError(f"every listed model failed on this page (last: {last[:200]})")


MAX_KEY_SPINS = 3                                # on a rate limit, try at most this many other keys, then all workers pause
_REASON = {"t": 0.0}


def _log_429(txt, log):
    """Show Google's own reason for a rate limit (at most once a minute)."""
    with _GATE_LOCK:
        if time.time() - _REASON["t"] < 60:
            return
        _REASON["t"] = time.time()
    log("429 reason: " + " ".join(txt.split())[:300], "WARN")


_SESSION = requests.Session()                    # one pool of kept-alive connections for all workers
_SESSION.mount("https://", requests.adapters.HTTPAdapter(pool_connections=4, pool_maxsize=32))
MAX_INFLIGHT = 5                                 # page images sent at once (limited by your upload speed, not by keys)
_INFLIGHT = threading.Semaphore(MAX_INFLIGHT)


def _call_gemini_one(cfg, img_b64, stop, log, prompt=None, schema=None, rotate=False):
    url = f"{cfg['base_url'].rstrip('/')}/models/{cfg['model']}:generateContent"
    ks = cfg.get("ks")                         # key pool (None = the single API key)
    body = {
        "contents": [{"parts": [
            {"inline_data": {"mime_type": "image/png", "data": img_b64}},
            {"text": prompt or cfg["prompt"]}]}],
        "generationConfig": {
            "temperature": 0,
            "maxOutputTokens": cfg["max_tokens"],
            "responseMimeType": "application/json",
            "responseSchema": schema or RESPONSE_SCHEMA},
        "safetySettings": SAFETY,
    }
    if str(cfg.get("img_fmt") or "png").lower().startswith("jp") and img_b64[:4] == "/9j/":
        body["contents"][0]["parts"][0]["inline_data"]["mime_type"] = "image/jpeg"
    tc = thinking_config(cfg)
    if tc:
        body["generationConfig"]["thinkingConfig"] = tc
    last = ""
    spun = 0
    attempt = -1
    while attempt < cfg["retries"]:
        attempt += 1
        if stop.is_set():
            raise InterruptedError()
        try:
            key, kidx = ks.take() if ks else (cfg["api_key"], 0)
        except _AllKeysExhausted:
            if "429" in last:
                raise QuotaExhausted(last)
            raise FatalError(last or "no usable API key")
        headers = {"x-goog-api-key": key, "Content-Type": "application/json"}
        wait = min(30 * 2 ** attempt, 300)
        while True:                               # honour a back-off set by any worker
            with _GATE_LOCK:
                gap = _GATE["until"] - time.time()
            if gap <= 0:
                break
            if stop.wait(min(gap, 5)):
                raise InterruptedError()
        t0 = time.time()
        tmo = float(cfg.get("timeout") or 90) * (2 if (prompt or schema) else 1)   # TOC / index / slices answer longer
        while not _INFLIGHT.acquire(timeout=1):
            if stop.is_set():
                raise InterruptedError()
        t0 = time.time()
        try:
            try:
                r = _SESSION.post(url, headers=headers, json=body, timeout=(60, tmo))   # 60 = connect AND image upload per send
            finally:
                _INFLIGHT.release()
        except requests.RequestException as e:
            last = f"network error after {int(time.time() - t0)}s: {e}"
            wait = min(wait, 5 * 2 ** attempt)        # transient: retry soon
        else:
            if time.time() - t0 > 45:
                log(f"slow reply: {int(time.time() - t0)}s (key #{kidx + 1})", "WARN")
            if r.status_code == 200:
                data = r.json()
                if rotate and _bad_output(data):
                    raise _ModelError("200 OK but the answer was empty or not valid JSON")
                return data
            txt = r.text
            last = f"HTTP {r.status_code}: {txt[:200]}"
            if r.status_code >= 500:                      # overloaded / unavailable: retry soon, not after minutes
                wait = min(wait, 10 * 2 ** attempt)
            if r.status_code == 404:
                if rotate:
                    raise _ModelError(last)
                raise FatalError(last)
            if ks and (r.status_code in (401, 403) or (r.status_code == 400 and "API key" in txt)):
                if ks.retire(kidx):
                    log(f"key #{kidx + 1} of {len(ks.keys)} refused: {last[:120]}", "WARN")
                attempt -= 1                   # retry at once with the next key
                continue
            if r.status_code in (401, 403) or (r.status_code == 400 and "API key" in txt):
                raise FatalError(last)
            if r.status_code == 400:
                if rotate:
                    raise _ModelError(last)
                raise PageError(last)
            if r.status_code == 429:
                if ks and "PerDay" in txt:
                    if ks.retire(kidx):
                        log(f"key #{kidx + 1} of {len(ks.keys)} out of daily quota", "WARN")
                    attempt -= 1
                    continue
                if "PerDay" in txt:
                    raise QuotaExhausted(last)
                _log_429(txt, log)
                if ks and spun < min(ks.live() - 1, MAX_KEY_SPINS):      # try a few other keys, then wait
                    spun += 1
                    if spun == 1:
                        log(f"key #{kidx + 1} of {len(ks.keys)} rate-limited (per minute): trying the other keys", "WARN")
                    ks.rotate(kidx, _retry_delay(txt, 60.0))
                    attempt -= 1
                    continue
                if rotate:                            # per-minute limit of this model: next model, no waiting
                    raise _ModelError(last)
                spun = 0
                m = re.search(r'"retryDelay":\s*"(\d+(?:\.\d+)?)s"', txt)
                if m:
                    wait = min(float(m.group(1)) + 2, 300)
                with _GATE_LOCK:
                    announce = time.time() + wait > _GATE["until"] + 1
                    _GATE["until"] = max(_GATE["until"], time.time() + wait)
                if announce:
                    log(f"rate limit (HTTP 429) on every key tried: all workers pause for {int(wait)}s", "WARN")
        if rotate:                                    # network error / server error: next model, no retry
            raise _ModelError(last)
        if attempt == cfg["retries"]:
            break
        log(f"{last} - retry {attempt + 1}/{cfg['retries']} in {int(wait)}s", "WARN")
        if stop.wait(wait):
            raise InterruptedError()
    if "429" in last:
        raise QuotaExhausted(last)
    raise PageError(last)


def parse_response(data, toc=False):
    fb = data.get("promptFeedback") or {}
    if fb.get("blockReason"):
        raise PageError(f"blocked: {fb['blockReason']}", fb["blockReason"])
    cands = data.get("candidates") or []
    if not cands:
        raise PageError("no candidates returned")
    c = cands[0]
    finish = c.get("finishReason")
    parts = (c.get("content") or {}).get("parts") or []
    txt = "".join(p.get("text", "") for p in parts if not p.get("thought"))
    if not txt:
        raise PageError(f"empty output (finishReason={finish})", finish)
    try:
        obj = json.loads(txt)
    except ValueError:
        raise PageError(f"invalid JSON (finishReason={finish})", finish)
    u = data.get("usageMetadata") or {}
    def lvl(v):
        try:
            return min(max(int(v), 1), 3)
        except (TypeError, ValueError):
            return 3
    heads, entries = [], []
    if toc:
        for e in obj.get("entries") or []:
            t = (e.get("title") or "").strip()
            if t:
                # 4th item: volume number (only the shared-index prompt asks for it; None otherwise)
                entries.append((t, lvl(e.get("level")), e.get("printed_page") or None, parse_int(e.get("volume"))))
    else:
        for h in obj.get("headings") or []:
            t = (h.get("text") or "").strip()
            if t:
                heads.append((t, lvl(h.get("level"))))
    return {
        "text": obj.get("text") or "",
        "headings": heads,
        "entries": entries,
        "printed": (obj.get("printed_page") or None),
        "finish": finish,
        "tin": u.get("promptTokenCount"),
        "tout": u.get("candidatesTokenCount"),
        "tthink": u.get("thoughtsTokenCount"),
        "raw": txt,
        "model": data.get("_model"),
    }

# ----------------------------------------------------------------------------
# Worker
# ----------------------------------------------------------------------------
class Worker(threading.Thread):
    def __init__(self, cfg, files, ui_q, stop_evt):
        super().__init__(daemon=True)
        self.cfg, self.files, self.q, self.stop = cfg, files, ui_q, stop_evt
        self.db = None
        self.requests = 0
        self.book_id = None
        self.tok_in = self.tok_out = self.tok_think = 0
        self.owner = None

    def log(self, msg, level="INFO", page=None):
        self.q.put(("log", level, msg))
        if self.db is not None and threading.get_ident() == self.owner:   # sqlite: owner thread only
            try:
                self.db.execute(
                    "INSERT INTO ocr_log(ts,book_id,pdf_page,level,message) VALUES(?,?,?,?,?)",
                    (now(), self.book_id, page, level, msg))
            except sqlite3.Error:
                pass

    def run(self):
        self.owner = threading.get_ident()
        _GATE["until"] = 0.0
        try:
            self.db, warns = open_db(self.cfg["db_path"])
            for w in warns:
                self.log(w, "WARN")
            self.log(f"Database ready: {self.cfg['db_path']}")
            nid = self.db.execute("SELECT value FROM meta WHERE key='normalizer'").fetchone()
            if not nid or nid[0] != NORMALIZER_ID:
                self.log("This DB was built with an older text normalizer - click 'Re-normalize DB' "
                         "(local, no API calls) so it matches the main app's search.", "WARN")
            for it in self.files:
                if self.stop.is_set():
                    break
                self.process_item(it)
        except FatalError as e:
            self.log(f"Fatal: {e}", "ERROR")
        except QuotaExhausted as e:
            self.log(f"Quota exhausted ({e}). Stopped; run again later to resume.", "WARN")
        except Exception:
            self.log(traceback.format_exc(), "ERROR")
        finally:
            if self.db is not None:
                self.log(f"Session: {self.requests} requests, tokens in/out/thinking = {self.tok_in}/{self.tok_out}/{self.tok_think}")
                try:
                    self.db.commit()
                    self.db.close()
                except sqlite3.Error:
                    pass
            self.q.put(("done", "gemini"))

    def process_item(self, it):
        self.process_book(it)

    def limit_reached(self):
        cap = self.cfg["cap"]
        if cap and self.requests >= cap:
            self.log(f"Session request cap ({cap}) reached", "WARN")
            self.stop.set()
            return True
        return False

    def link_toc_source(self, bid, it, kind):
        """Remember in the DB which index volume this content volume takes its TOC from (or clear the link)."""
        db = self.db
        src = (it.get("toc_src") or "").strip()
        if kind == "index" or not src or os.path.normcase(src) == os.path.normcase(it["path"]):
            db.execute("UPDATE books SET toc_book_id=NULL WHERE id=?", (bid,))
            return
        src_it = next((f for f in self.files if f["path"] == src), None)
        if not src_it or not os.path.isfile(src):
            self.log(f"TOC volume '{os.path.basename(src)}' is not in the queue; the link was left unchanged", "WARN")
            return
        with fitz.open(src) as d:
            n = d.page_count
        sid = ensure_book(db, src_it, src, n)
        db.execute("UPDATE books SET toc_book_id=? WHERE id=?", (sid, bid))
        self.log(f"TOC for this volume comes from the index volume '{src_it['title']}'")

    def process_book(self, it):
        c, db = self.cfg, self.db
        path = it["path"]
        kind = norm_kind(it.get("kind"))
        self.log(f"Opening {os.path.basename(path)} ...")
        fhash = sha256_file(path)
        doc = fitz.open(path)
        n = doc.page_count
        pver = hashlib.sha1((c["prompt"] + TOC_PROMPT).encode("utf-8")).hexdigest()[:8]
        row = db.execute("SELECT id FROM books WHERE file_hash=?", (fhash,)).fetchone()
        if row:
            bid = row[0]
            db.execute("UPDATE books SET title=?,author=?,volume=?,kind=?,category=?,file_path=?,total_pages=?,"
                       "ocr_model=?,prompt_version=?,updated_at=? WHERE id=?",
                       (it["title"], it["author"], it["volume"], kind, it.get("category") or "", path, n,
                        c["model"], pver, now(), bid))
        else:
            bid = db.execute(
                "INSERT INTO books(title,author,volume,kind,category,file_name,file_path,file_hash,total_pages,"
                "ocr_model,prompt_version,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (it["title"], it["author"], it["volume"], kind, it.get("category") or "", os.path.basename(path), path,
                 fhash, n, c["model"], pver, now(), now())).lastrowid
        if it.get("restart"):
            purge_book(db, bid)
            self.log(f"'{it['title']}': start over - everything stored for this book was erased")
        self.book_id = bid
        self.link_toc_source(bid, it, kind)
        pair = norm_pair(it.get("pair"))
        if kind == "index":
            db.execute("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)",
                       (f"volmap:{bid}", (it.get("volmap") or "").strip()))
            old_pair = meta_get(db, f"tocpair:{bid}")
            if old_pair is not None and old_pair != pair:      # pair order changed: read the index pages again
                db.execute("DELETE FROM meta WHERE key LIKE ?", (f"toc:{bid}:%",))
                self.log(f"Pair order changed ({old_pair} -> {pair}): the index pages will be read again")
            db.execute("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)", (f"tocpair:{bid}", pair))
        db.commit()

        # PDF outline (free, accurate when present)
        toc = doc.get_toc()
        has_outline = db.execute(
            "SELECT 1 FROM sections WHERE book_id=? AND source='pdf_outline' LIMIT 1", (bid,)).fetchone()
        if toc and not has_outline:
            k = 0
            for lvl, title, pg in toc:
                if 1 <= pg <= n and title.strip() and not SCAN_NAME_RE.search(title.strip()):
                    db.execute("INSERT INTO sections(book_id,pdf_page,seq,level,heading_text,heading_norm,source)"
                               " VALUES(?,?,?,?,?,?,'pdf_outline')",
                               (bid, pg, k, min(max(lvl, 1), 3), title.strip(), normalize(title)))
                    k += 1
            if k:
                db.execute("UPDATE books SET has_outline=1 WHERE id=?", (bid,))
            self.log(f"PDF outline found: {k} entries stored (scanner file-name bookmarks skipped)")
        db.commit()

        first = max(1, c["start"] or 1)
        last = min(n, c["end"] or n)
        rng = parse_range(it.get("toc"))
        if rng:
            toc_pages = sorted(range(max(1, rng[0]), min(n, rng[1]) + 1))
        elif kind == "index":           # an index volume without a range: every page holds entries
            toc_pages = list(range(first, last + 1))
        else:
            toc_pages = []
        done = {r[0] for r in db.execute(
            "SELECT pdf_page FROM pages WHERE book_id=? AND status='done'", (bid,))}
        todo = [p for p in range(first, last + 1) if p not in done and p not in toc_pages]
        self.log(f"'{it['title']}': {n} pages, {len(done)} already done, {len(todo)} to process"
                 + (f", {'index' if kind == 'index' else 'TOC'} pages {toc_pages[0]}-{toc_pages[-1]}"
                    if toc_pages else ""))

        try:
            for k, pno in enumerate(toc_pages, 1):   # table-of-contents pass (structured entries)
                if self.stop.is_set() or self.limit_reached():
                    break
                if db.execute("SELECT 1 FROM meta WHERE key=?", (f"toc:{bid}:{pno}",)).fetchone():
                    continue
                try:
                    self.ocr_page(doc, bid, n, pno, toc=True, index=(kind == "index"), pair=pair)
                except InterruptedError:
                    break
                self.q.put(("progress", k, len(toc_pages), f"{it['title']} - TOC page {pno}"))
                self.stop.wait(c["delay"])
            self.run_pages_parallel(doc, bid, n, todo, it)
            if self.stop.is_set():
                self.log("Stopped (user request or cap)", "WARN")
        finally:
            self.postprocess(bid)

    def page_label(self, page):
        try:
            return page.get_label() or None
        except Exception:
            return None

    def render_page(self, doc, pno, band=None):
        """band=(top, bottom) as fractions of the page height renders just that horizontal slice."""
        page = doc[pno - 1]
        clip = None
        if band:
            r = page.rect
            clip = fitz.Rect(r.x0, r.y0 + r.height * band[0], r.x1, r.y0 + r.height * band[1])
        pix = page.get_pixmap(dpi=self.cfg["dpi"], colorspace=fitz.csGRAY, clip=clip)
        if str(self.cfg.get("img_fmt") or "png").lower().startswith("jp"):
            try:
                self.mime = "image/jpeg"
                return base64.b64encode(pix.tobytes("jpeg", jpg_quality=95)).decode()
            except Exception:                     # old PyMuPDF without jpg_quality: fall back to PNG
                pass
        self.mime = "image/png"
        return base64.b64encode(pix.tobytes("png")).decode()

    def fetch_page(self, img, toc=False, index=False, pair="auto"):
        """API call + parse only (no DB, no fitz): safe to run in a pool thread."""
        if toc:
            prompt, schema = ((index_prompt(pair), RESPONSE_SCHEMA_INDEX) if index else (TOC_PROMPT, RESPONSE_SCHEMA_TOC))
        else:
            prompt, schema = None, None
        data = call_gemini(self.cfg, img, self.stop, self.log, prompt, schema)
        return parse_response(data, toc)

    def ocr_page(self, doc, bid, n, pno, toc=False, index=False, pair="auto"):
        label = self.page_label(doc[pno - 1])
        try:
            img = self.render_page(doc, pno)
            self.requests += 1
            res = self.fetch_page(img, toc, index, pair)
        except PageError as e:
            return self.fail_page(bid, pno, n, label, e)
        return self.commit_page(bid, pno, n, label, res, toc)

    def fail_page(self, bid, pno, n, label, e):
        self.save_page(bid, pno, label, "error", str(e), None, e.finish)
        self.db.commit()
        self.log(f"Page {pno}/{n} FAILED: {e}", "ERROR", page=pno)
        return False

    def commit_page(self, bid, pno, n, label, res, toc=False):
        db = self.db
        self.tok_in += res["tin"] or 0
        self.tok_out += res["tout"] or 0
        self.tok_think += res.get("tthink") or 0
        self.save_page(bid, pno, label, "done", None, res)
        db.execute("DELETE FROM sections WHERE book_id=? AND pdf_page=? AND source='gemini'", (bid, pno))
        row = db.execute("SELECT title FROM books WHERE id=?", (bid,)).fetchone()
        btitle = row[0] if row else ""
        res["headings"] = [(t, l) for t, l in res["headings"] if not (btitle and is_book_title(t, btitle))]
        for seq, (t, lvl) in enumerate(res["headings"]):
            db.execute("INSERT INTO sections(book_id,pdf_page,seq,level,heading_text,heading_norm,source)"
                       " VALUES(?,?,?,?,?,?,'gemini')", (bid, pno, seq, lvl, t, normalize(t)))
        if toc:
            db.execute("DELETE FROM toc_entries WHERE book_id=? AND src_pdf_page=?", (bid, pno))
            for seq, (t, lvl, pp, vol) in enumerate(res["entries"]):
                db.execute("INSERT INTO toc_entries(book_id,seq,level,title,title_norm,printed_page,"
                           "printed_int,src_pdf_page,vol) VALUES(?,?,?,?,?,?,?,?,?)",
                           (bid, seq, lvl, t, match_norm(t), pp, parse_int(pp), pno, vol))
            db.execute("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)", (f"toc:{bid}:{pno}", now()))
        db.commit()
        extra = (f"{len(res['entries'])} TOC entries" if toc
                 else f"{len(res['headings'])} headings, printed={res['printed']}")
        th = res.get("tthink")
        self.log(f"Page {pno}/{n} OK{' [TOC]' if toc else ''} - {len(res['text'])} chars, {extra}, "
                 f"tokens in/out/think = {res['tin']}/{res['tout']}/{th if th is not None else 0}", page=pno)
        return True

    def run_pages_parallel(self, doc, bid, n, todo, it):
        """Body pages through a bounded thread pool. Rendering and every DB write stay on this
        thread; pool threads only do the HTTP call. workers=1 behaves like the old sequential loop."""
        c = self.cfg
        workers = max(1, int(c.get("workers") or 1))
        total, finished = len(todo), 0
        pending = {}                      # future -> (pno, label)
        born = {}                         # future -> time the request was sent
        it_ = iter(todo)
        ex = concurrent.futures.ThreadPoolExecutor(max_workers=workers)
        try:
            exhausted = False
            while True:
                while not exhausted and len(pending) < workers:
                    if self.stop.is_set() or self.limit_reached():
                        exhausted = True
                        break
                    pno = next(it_, None)
                    if pno is None:
                        exhausted = True
                        break
                    label = self.page_label(doc[pno - 1])
                    try:
                        img = self.render_page(doc, pno)
                    except Exception as e:
                        self.fail_page(bid, pno, n, label, PageError(f"render failed: {e}"))
                        finished += 1
                        continue
                    self.requests += 1
                    fut = ex.submit(self.fetch_page, img)
                    pending[fut] = (pno, label)
                    born[fut] = time.time()
                    if self.stop.wait(c["delay"]):
                        exhausted = True
                        break
                if not pending:
                    break
                done, _ = concurrent.futures.wait(
                    list(pending), timeout=30, return_when=concurrent.futures.FIRST_COMPLETED)
                if not done:                  # nothing came back for 30 s: say so instead of staying silent
                    oldest = max(time.time() - born[f] for f in pending)
                    self.log(f"still waiting for {len(pending)} reply(ies); the oldest request is "
                             f"{int(oldest)}s old", "WARN")
                    continue
                for fut in done:
                    born.pop(fut, None)
                    pno, label = pending.pop(fut)
                    try:
                        res = fut.result()
                    except PageError as e:
                        self.fail_page(bid, pno, n, label, e)
                    except InterruptedError:
                        exhausted = True
                        continue
                    else:
                        self.commit_page(bid, pno, n, label, res)
                    finished += 1
                    self.q.put(("progress", finished, total, f"{it['title']} - page {pno}"))
        finally:
            for f in pending:
                f.cancel()
            ex.shutdown(wait=True)

    def save_page(self, bid, pno, label, status, err, res, finish=None):
        r = res or {}
        text = r.get("text")
        printed = r.get("printed")
        self.db.execute(
            """INSERT INTO pages(book_id,pdf_page,pdf_label,printed_page,printed_int,text_raw,text_norm,
                 status,error,finish_reason,ocr_model,tokens_in,tokens_out,raw_response,ocr_at)
               VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
               ON CONFLICT(book_id,pdf_page) DO UPDATE SET
                 pdf_label=excluded.pdf_label, printed_page=excluded.printed_page,
                 printed_int=excluded.printed_int, text_raw=excluded.text_raw, text_norm=excluded.text_norm,
                 status=excluded.status, error=excluded.error, finish_reason=excluded.finish_reason,
                 ocr_model=excluded.ocr_model, tokens_in=excluded.tokens_in, tokens_out=excluded.tokens_out,
                 raw_response=excluded.raw_response, ocr_at=excluded.ocr_at""",
            (bid, pno, label, printed, parse_int(printed), text, normalize(text) if text else None,
             status, err, r.get("finish") or finish, r.get("model") or self.cfg["model"], r.get("tin"), r.get("tout"),
             None, now()))      # raw_response is no longer kept: it only duplicated text_raw + headings

    # -- post-processing (idempotent; runs after every book/run) ---------------
    def postprocess(self, bid):
        try:
            kind = self.db.execute("SELECT kind FROM books WHERE id=?", (bid,)).fetchone()
            kind = kind[0] if kind else "book"
            self.fix_page_numbers(bid)
            if kind == "index":
                # An index volume is searchable text only: it gets no heading context itself, but its entries
                # are (re)resolved for every content volume that points to it, whichever was processed first.
                self.resolve_linked(bid)
            else:
                n_rh = drop_running_headers(self.db, bid)
                if n_rh:
                    self.log(f"Removed {n_rh} repeated running-header headings")
                self.resolve_toc(bid)
                self.assign_context(bid)
            self.db.commit()
            self.log("Post-processing done (page numbers, TOC, heading context)")
        except Exception:
            self.log("Post-processing failed:\n" + traceback.format_exc(), "ERROR")

    def fix_page_numbers(self, bid):
        """Piecewise printed-page inference: a printed number is trusted when its (printed - pdf) offset
        matches that of its nearest known neighbours; other pages take the offset of the nearest trusted page."""
        db = self.db
        rows = db.execute("SELECT pdf_page, printed_int FROM pages WHERE book_id=? AND status='done' "
                          "ORDER BY pdf_page", (bid,)).fetchall()
        known = [(p, pi - p) for p, pi in rows if pi is not None]
        suspect = {}
        for p, pi in rows:
            if pi is None:
                continue
            nd = [d for q, d in known if q < p][-2:] + [d for q, d in known if q > p][:2]
            suspect[p] = 1 if (nd and (pi - p) not in nd) else 0
        good = [(q, d) for q, d in known if not suspect.get(q)]
        for p, pi in rows:
            if pi is not None and not suspect[p]:
                inf = pi
            else:
                cand = [(abs(q - p), q, d) for q, d in good if q != p]
                inf = p + min(cand)[2] if cand else None
            if inf is not None and inf < 1:
                inf = None
            db.execute("UPDATE pages SET printed_inferred=?,printed_suspect=? WHERE book_id=? AND pdf_page=?",
                       (inf, suspect.get(p, 0), bid, p))
        if good:
            off, cnt = Counter(d for _, d in good).most_common(1)[0]
            db.execute("UPDATE books SET page_offset=?,updated_at=? WHERE id=?", (off, now(), bid))
        self.log(f"Page numbers: {len(good)} trusted, {sum(suspect.values())} suspect")

    def shared_entries(self, bid):
        """TOC entries for this content volume taken from its linked index volume: only the entries whose
        volume (printed in the index, else from the index's Vol map) equals this book's Volume number."""
        db = self.db
        r = db.execute("SELECT toc_book_id, volume, title FROM books WHERE id=?", (bid,)).fetchone()
        if not r or not r[0]:
            return []
        sid, volume, title = r
        myvol = parse_int(volume)
        if myvol is None:
            self.log(f"'{title}': set its Volume number so entries of the shared index can be assigned to it", "WARN")
            return []
        try:
            vmap = parse_volmap(meta_get(db, f"volmap:{sid}"))
        except ValueError as e:
            self.log(f"Vol map of the index volume ignored: {e}", "WARN")
            vmap = []
        out, unassigned = [], 0
        for eid, lvl, t, tn, pi, sp, vol in db.execute(
                "SELECT id, level, title, title_norm, printed_int, src_pdf_page, vol FROM toc_entries "
                "WHERE book_id=? ORDER BY src_pdf_page, seq", (sid,)).fetchall():
            ev = entry_volume(vol, pi, vmap)
            if ev is None:
                unassigned += 1
            elif ev == myvol:
                out.append((eid, lvl, t, tn, pi, sp))
        if unassigned:
            self.log(f"Shared index: {unassigned} entries have no volume (not printed in the index and not "
                     f"covered by its Vol map)", "WARN")
        return out

    def resolve_linked(self, sid):
        """Re-resolve the TOC (and heading context) of every book linked to this index volume."""
        db = self.db
        for cid, title in db.execute("SELECT id, title FROM books WHERE toc_book_id=?", (sid,)).fetchall():
            self.log(f"Resolving the shared index for '{title}'")
            self.resolve_toc(cid)
            self.assign_context(cid)

    def resolve_toc(self, bid):
        """Map TOC entries (printed pages) to PDF pages, verify titles against page text, store as sections('toc').
        Entries come from the book's own TOC pages; only when it has none, from its linked index volume."""
        db = self.db
        ents = db.execute("SELECT id, level, title, title_norm, printed_int, src_pdf_page FROM toc_entries "
                          "WHERE book_id=? ORDER BY src_pdf_page, seq", (bid,)).fetchall()
        shared = False
        if not ents:
            ents = self.shared_entries(bid)
            shared = bool(ents)
        if not ents:
            return
        # Body = the pages on the far side of the book's own TOC: after it for a front TOC, before it for a
        # back TOC (TOC pages in the second half of the PDF). A shared index volume has its own pages elsewhere.
        toc_lo = 0 if shared else min(e[5] for e in ents)
        toc_hi = 0 if shared else max(e[5] for e in ents)
        last_pg = db.execute("SELECT MAX(pdf_page) FROM pages WHERE book_id=?", (bid,)).fetchone()[0] or 0
        toc_at_back = (not shared) and toc_lo > last_pg / 2
        pages, by_printed, by_inf = {}, {}, {}
        for p, raw, inf, pi, sus in db.execute(
                "SELECT pdf_page,text_raw,printed_inferred,printed_int,printed_suspect FROM pages "
                "WHERE book_id=? AND status='done' AND pdf_page>0 ORDER BY pdf_page", (bid,)):
            if not shared and (p >= toc_lo if toc_at_back else p <= toc_hi):
                continue
            pages[p] = [match_norm(ln) for ln in (raw or "").splitlines() if ln.strip()]
            if pi is not None and not sus:
                by_printed.setdefault(pi, p)
            if inf is not None:
                by_inf.setdefault(inf, p)
        db.execute("DELETE FROM sections WHERE book_id=? AND source='toc'", (bid,))
        k = verified = pending = 0
        for eid, lvl, title, tn, pi, _ in ents:
            p0 = None if pi is None else (by_printed.get(pi) or by_inf.get(pi))
            pdf, score, ok = None, 0.0, 0
            if p0 is not None:
                best = (-1.0, p0)
                for p in (p0, p0 - 1, p0 + 1):
                    if p in pages:
                        s = title_score(tn, pages[p])
                        if s > best[0] + 1e-9:
                            best = (s, p)
                score, pdf = max(best[0], 0.0), best[1]
                ok = 1 if score >= 0.75 else 0
                if not ok:
                    pdf = p0
            else:
                pending += 1
            db.execute("UPDATE toc_entries SET pdf_page=?,matched=?,score=? WHERE id=?",
                       (pdf, ok, round(score, 3), eid))
            if pdf is not None:
                db.execute("INSERT INTO sections(book_id,pdf_page,seq,level,heading_text,heading_norm,source)"
                           " VALUES(?,?,?,?,?,?,'toc')", (bid, pdf, k, lvl, title, tn))
                k += 1
            verified += ok
        self.log(f"TOC{' (shared index volume)' if shared else ''}: {len(ents)} entries, {verified} verified "
                 f"against page text, {k - verified} unverified, {pending} not yet placeable")

    def assign_context(self, bid):
        """Heading state (h1..h3) at the END of each page. Precedence: PDF outline > TOC > model headings."""
        db = self.db

        def has(s):
            return db.execute("SELECT 1 FROM sections WHERE book_id=? AND source=? LIMIT 1", (bid, s)).fetchone()
        src = "pdf_outline" if has("pdf_outline") else "toc" if has("toc") else "gemini"
        by_page = defaultdict(list)
        for pg, lvl, txt in db.execute(
                "SELECT pdf_page, level, heading_text FROM sections WHERE book_id=? AND source=? "
                "ORDER BY pdf_page, seq", (bid, src)):
            by_page[pg].append((lvl, txt))
        state = [None, None, None]
        for (pg,) in db.execute("SELECT pdf_page FROM pages WHERE book_id=? ORDER BY pdf_page", (bid,)).fetchall():
            for lvl, txt in by_page.get(pg, []):
                state[lvl - 1] = txt
                for j in range(lvl, 3):
                    state[j] = None
            db.execute("UPDATE pages SET h1=?,h2=?,h3=? WHERE book_id=? AND pdf_page=?",
                       (state[0], state[1], state[2], bid, pg))
        self.log(f"Heading context built from '{src}' headings")


# ----------------------------------------------------------------------------
# On-demand pass: pages Gemini refused with finishReason=RECITATION, read again in slices
# ----------------------------------------------------------------------------
_INK = bytes(1 if b < 140 else 0 for b in range(256))        # dark pixel -> 1, for fast ink counts per pixel row

SLICE_NOTE = ("\n\nNOTE: this image is only a horizontal slice of a page, cut between two lines. Transcribe exactly "
              "what is visible in this slice and nothing else; do not complete, continue or guess text that is not "
              "shown. Set printed_page to null unless a page number is actually visible in this slice.")


class SplitWorker(Worker):
    """Not part of the regular pass. For the selected books it takes the pages whose last attempt failed with
    RECITATION, cuts each page image at a blank gap between lines into two slices (a slice that is refused again
    is cut in two again, down to eighths of the page), reads the slices and joins the results in order. A page is saved only when every slice was
    read completely; otherwise its row is left exactly as it was."""
    MAX_DEPTH = 3                      # 1 = halves, 2 = quarters, 3 = eighths

    def process_item(self, it):
        c, db = self.cfg, self.db
        path = it["path"]
        title = it["title"]
        kind = norm_kind(it.get("kind"))
        if kind == "index":
            self.log(f"'{title}' is an index volume - this pass handles body pages only; skipped", "WARN")
            return
        row = db.execute("SELECT id FROM books WHERE file_hash=?", (sha256_file(path),)).fetchone() \
            or db.execute("SELECT id FROM books WHERE file_path=?", (path,)).fetchone()
        if not row:
            self.log(f"'{title}' is not in the database yet - nothing to retry", "WARN")
            return
        bid = row[0]
        self.book_id = bid
        doc = fitz.open(path)
        n = doc.page_count
        rng = parse_range(it.get("toc"))
        skip = set(range(max(1, rng[0]), min(n, rng[1]) + 1)) if rng else set()        # table-of-contents pages
        pages = [r[0] for r in db.execute(
            "SELECT pdf_page FROM pages WHERE book_id=? AND status='error' AND finish_reason='RECITATION' "
            "ORDER BY pdf_page", (bid,)) if 1 <= r[0] <= n and r[0] not in skip]
        if not pages:
            self.log(f"'{title}': no pages that failed with RECITATION")
            return
        self.log(f"'{title}': {len(pages)} page(s) failed with RECITATION - reading them in slices")
        fixed = 0
        try:
            for k, pno in enumerate(pages, 1):
                if self.stop.is_set():
                    break
                self.limit_reached()
                if self.stop.is_set():
                    break
                label = self.page_label(doc[pno - 1])
                try:
                    parts = self.read_part(doc, pno, 0.0, 1.0, 0, True)
                    res = self.merge_parts(parts)
                except PageError as e:           # the row is left untouched, so this page can be tried again
                    self.log(f"Page {pno}/{n} could not be read in slices: {e} - its row is unchanged", "ERROR", page=pno)
                    self.q.put(("progress", k, len(pages), f"{title} - page {pno} (still refused)"))
                    continue
                except InterruptedError:
                    break
                self.commit_page(bid, pno, n, label, res)
                self.db.execute("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)",
                                (f"parts:{bid}:{pno}", f"{len(parts)} slices, {now()}"))
                self.db.commit()
                self.log(f"Page {pno}/{n} recovered: read in {len(parts)} slices (check it against the scan)", page=pno)
                fixed += 1
                self.q.put(("progress", k, len(pages), f"{title} - page {pno} (recovered)"))
        finally:
            doc.close()
            self.log(f"'{title}': {fixed} of {len(pages)} page(s) recovered")
            if fixed:
                self.postprocess(bid)

    def read_part(self, doc, pno, y0, y1, depth, force_split=False):
        """-> list of parsed results (top to bottom) covering the band y0..y1 of the page."""
        if not force_split:
            img = self.render_page(doc, pno, (y0, y1))
            self.requests += 1
            try:
                data = call_gemini(self.cfg, img, self.stop, self.log, self.cfg["prompt"] + SLICE_NOTE)
                res = parse_response(data)
                if self.stop.wait(self.cfg["delay"]):
                    raise InterruptedError()
                return [res]
            except PageError as e:
                if e.finish != "RECITATION" or depth >= self.MAX_DEPTH:
                    raise
                self.log(f"Page {pno}: slice {y0:.2f}-{y1:.2f} refused again - cutting it in two", "WARN", page=pno)
        cut = self.find_cut(doc, pno, y0, y1)
        return (self.read_part(doc, pno, y0, cut, depth + 1) + self.read_part(doc, pno, cut, y1, depth + 1))

    def find_cut(self, doc, pno, y0, y1):
        """Where to cut the band y0..y1 (a fraction of the page height): the middle of the widest blank gap in its
        central 40% (a gap between lines, so no line is cut through), or the least inked pixel row if there is none."""
        page = doc[pno - 1]
        r = page.rect
        clip = fitz.Rect(r.x0, r.y0 + r.height * y0, r.x1, r.y0 + r.height * y1)
        pix = page.get_pixmap(dpi=100, colorspace=fitz.csGRAY, clip=clip)
        w, h, st, s = pix.width, pix.height, pix.stride, pix.samples
        a, b = int(w * 0.05), int(w * 0.95)                      # ignore scanner edge shadows
        ink = [sum(s[i * st + a:i * st + b].translate(_INK)) for i in range(h)]
        lo, hi = int(h * 0.30), int(h * 0.70)
        limit = max(3, int((b - a) * 0.01))
        best, run_start = None, None                              # best = (length, -distance to centre, start, end)
        for i in range(lo, hi + 2):
            blank = i <= hi and ink[i] <= limit
            if blank and run_start is None:
                run_start = i
            elif not blank and run_start is not None:
                run = (i - run_start, -abs((run_start + i) / 2 - h / 2), run_start, i - 1)
                if best is None or run[:2] > best[:2]:
                    best = run
                run_start = None
        if best:
            row = (best[2] + best[3]) // 2
        else:
            row = min(range(lo, hi + 1), key=lambda i: (sum(ink[max(i - 1, 0):i + 2]), abs(i - h / 2)))
            self.log(f"Page {pno}: no clear gap between lines near the middle - cutting at the least inked row", "WARN", page=pno)
        return y0 + (y1 - y0) * row / h

    @staticmethod
    def merge_parts(parts):
        """One page result from the slice results. Raises PageError when any slice did not end normally or
        nothing was read at all, so an incomplete page is never saved as done."""
        for p in parts:
            if p.get("finish") != "STOP":
                raise PageError(f"a slice ended with finishReason={p.get('finish')}", p.get("finish"))
        text = "\n".join(p["text"].strip("\n") for p in parts if p["text"].strip())
        if not text.strip():
            raise PageError("no text was read from any slice")
        def total(k):
            return sum(p.get(k) or 0 for p in parts)
        return {"text": text,
                "headings": [h for p in parts for h in p["headings"]],
                "entries": [],
                "printed": next((p["printed"] for p in parts if p["printed"]), None),
                "finish": "STOP",
                "tin": total("tin"), "tout": total("tout"), "tthink": total("tthink"),
                "raw": "", "model": next((p.get("model") for p in parts if p.get("model")), None)}


# ----------------------------------------------------------------------------
# Tesseract word-box worker (process pool; independent of the Gemini quota)
# ----------------------------------------------------------------------------
class TessWorker(threading.Thread):
    def __init__(self, cfg, files, ui_q, stop_evt):
        super().__init__(daemon=True)
        self.cfg, self.files, self.q, self.stop = cfg, files, ui_q, stop_evt
        self.db = None
        self.book_id = None

    def log(self, msg, level="INFO", page=None):
        self.q.put(("log", level, "[Tesseract] " + msg))
        if self.db is not None:
            try:
                self.db.execute(
                    "INSERT INTO ocr_log(ts,book_id,pdf_page,level,message) VALUES(?,?,?,?,?)",
                    (now(), self.book_id, page, level, "[Tesseract] " + msg))
            except sqlite3.Error:
                pass

    def run(self):
        try:
            c = self.cfg
            exe = owb.find_tesseract(c["tess_path"])
            if not exe:
                self.log("tesseract.exe not found. Set its path in the Tesseract box (file or install folder).",
                         "ERROR")
                return
            self.engine = "tesseract " + owb.tesseract_version(exe)
            self.exe = exe
            self.db, _ = open_db(c["db_path"])
            self.log(f"{self.engine} ({exe}); lang={c['tess_lang']}, {c['tess_dpi']} DPI, "
                     f"{c['tess_workers']} worker(s)")
            for it in self.files:
                if self.stop.is_set():
                    break
                self.process_book(it)
        except Exception:
            self.log(traceback.format_exc(), "ERROR")
        finally:
            if self.db is not None:
                try:
                    self.db.commit()
                    self.db.close()
                except sqlite3.Error:
                    pass
            self.q.put(("done", "tesseract"))

    def process_book(self, it):
        c, db = self.cfg, self.db
        path = it["path"]
        with fitz.open(path) as doc:
            n = doc.page_count
        bid = ensure_book(db, it, path, n)
        self.book_id = bid
        db.commit()
        first = max(1, c["start"] or 1)
        last = min(n, c["end"] or n)
        have = set() if c["tess_force"] else {r[0] for r in db.execute(
            "SELECT pdf_page FROM word_boxes WHERE book_id=?", (bid,))}
        todo = [p for p in range(first, last + 1) if p not in have]
        self.log(f"'{it['title']}': {n} pages, {len(have)} already have boxes, {len(todo)} to process")
        if not todo:
            return
        args = [(path, p, c["tess_dpi"], self.exe, c["tess_lang"], c["tess_psm"], c["tess_data"] or None)
                for p in todo]
        workers = max(1, c["tess_workers"])
        done_n = fails = 0
        t0 = time.time()
        # Bounded submission: at most 2 tasks per worker in flight, so Stop only waits for those.
        pending = set()
        it_args = iter(args)
        with concurrent.futures.ProcessPoolExecutor(max_workers=workers) as ex:
            def fill():
                while len(pending) < workers * 2 and not self.stop.is_set():
                    a = next(it_args, None)
                    if a is None:
                        return
                    pending.add(ex.submit(owb.pool_task, a))
            fill()
            while pending:
                finished, _ = concurrent.futures.wait(pending, timeout=0.5,
                                                      return_when=concurrent.futures.FIRST_COMPLETED)
                for fut in finished:
                    pending.discard(fut)
                    pno, words, mean, w, h, err = fut.result()
                    done_n += 1
                    if err:
                        fails += 1
                        self.log(f"Page {pno}/{n} FAILED: {err}", "ERROR", page=pno)
                    else:
                        kept = owb.save_page(db, bid, pno, words, mean, w, h, normalize,
                                             self.engine, c["tess_lang"], c["tess_dpi"], c["tess_psm"])
                        db.commit()
                        self.log(f"Page {pno}/{n} OK - {len(kept)} words, mean conf {mean}", page=pno)
                    self.q.put(("progress", done_n, len(todo), f"Tesseract: {it['title']} - page {pno}"))
                fill()
        secs = time.time() - t0
        self.log(f"'{it['title']}': {done_n - fails} pages stored, {fails} failed, "
                 f"{secs / max(done_n, 1):.1f} s/page wall time")
        if self.stop.is_set():
            self.log("Stopped (user request); run again to resume", "WARN")


# ----------------------------------------------------------------------------
# GUI
# ----------------------------------------------------------------------------
# ────────────────────────────────────────────────────────────────────────────
# Embeddings -- Gemini batchEmbedContents -> vec_pages (+ vec_pages_bin)
# ────────────────────────────────────────────────────────────────────────────
def open_vec_db(path):
    """open_db() plus the sqlite-vec extension."""
    if not VEC_OK:
        raise sqlite3.OperationalError("sqlite-vec is not installed (pip install sqlite-vec)")
    db, warns = open_db(path)
    db.enable_load_extension(True)
    sqlite_vec.load(db)
    db.enable_load_extension(False)
    return db, warns


def meta_get(db, key):
    r = db.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
    return r[0] if r else None


def ensure_vec_table(db, dim, model=None):
    """Creates vec_pages / vec_pages_bin if missing and records the dimension (and the model, when given --
    maintenance calls leave the recorded model alone)."""
    have = meta_get(db, "embed_dim")
    if have and int(have) != dim:
        raise ValueError(f"vector size {dim} differs from the index ({have}); rebuild the embeddings")
    db.execute(f"CREATE VIRTUAL TABLE IF NOT EXISTS vec_pages USING vec0("
               f"embedding float[{int(dim)}] distance_metric=cosine, book_id integer partition key, "
               f"chunk_size={VEC_CHUNK})")
    if dim % 8 == 0:                                    # vec_quantize_binary needs a multiple of 8
        db.execute(f"CREATE VIRTUAL TABLE IF NOT EXISTS vec_pages_bin USING vec0("
                   f"embedding bit[{int(dim)}], book_id integer partition key, chunk_size={VEC_CHUNK})")
    db.execute("INSERT OR REPLACE INTO meta(key,value) VALUES('embed_dim',?)", (str(dim),))
    if model:
        db.execute("INSERT OR REPLACE INTO meta(key,value) VALUES('embed_model',?)", (model,))


def sync_vec(db):
    """Safety net, no API calls: (re)creates the 1-bit index from vec_pages and drops bookkeeping rows whose
    vector is missing, so those pages are embedded again on the next run. -> list of notes to log."""
    notes = []
    dim = meta_get(db, "embed_dim")
    if not dim:
        return notes
    try:
        ensure_vec_table(db, int(dim))                  # also creates vec_pages_bin on older DBs
    except (ValueError, sqlite3.OperationalError):
        return notes
    try:
        lost = db.execute("DELETE FROM page_embeddings WHERE page_id NOT IN (SELECT rowid FROM vec_pages)").rowcount
        if lost:
            notes.append(f"{lost} page(s) had no vector and will be embedded again")
    except sqlite3.OperationalError:
        pass
    try:
        # Row by row with a bound blob: inside INSERT ... SELECT (with a subquery) sqlite-vec loses the "bit"
        # subtype of vec_quantize_binary() and refuses the insert, which left this index empty.
        have = {r[0] for r in db.execute("SELECT rowid FROM vec_pages_bin")}
        todo = [(r[0], r[1], r[2]) for r in db.execute("SELECT rowid, embedding, book_id FROM vec_pages")
                if r[0] not in have]
        for pid, blob, bid in todo:
            db.execute("INSERT INTO vec_pages_bin(rowid, embedding, book_id) VALUES(?, vec_quantize_binary(?), ?)",
                       (pid, blob, bid))
        if todo:
            notes.append(f"binary index: {len(todo)} vector(s) added")
    except sqlite3.OperationalError as e:
        notes.append(f"binary index not filled: {e}")    # e.g. dimension not a multiple of 8
    return notes


def slim_vectors(db):
    """One-time migration for DBs built before the slim layout, where page_embeddings kept a float32 copy of
    every vector next to vec_pages. Makes sure vec_pages holds every vector, then rebuilds page_embeddings
    without that column. Idempotent. -> True if it converted something. Needs sqlite-vec loaded."""
    cols = [r[1] for r in db.execute("PRAGMA table_info(page_embeddings)")]
    if "vector" not in cols:
        return False
    if not VEC_OK:
        raise sqlite3.OperationalError("sqlite-vec is required to slim the embeddings table (pip install sqlite-vec)")
    first = db.execute("SELECT dim FROM page_embeddings LIMIT 1").fetchone()
    if first:
        ensure_vec_table(db, int(meta_get(db, "embed_dim") or first[0]))
        have = {r[0] for r in db.execute("SELECT rowid FROM vec_pages")}
        for pid, blob, bid in db.execute("SELECT page_id, vector, book_id FROM page_embeddings").fetchall():
            if pid not in have:
                db.execute("INSERT INTO vec_pages(rowid, embedding, book_id) VALUES(?,?,?)", (pid, blob, bid))
        missing = db.execute("SELECT COUNT(*) FROM page_embeddings "
                             "WHERE page_id NOT IN (SELECT rowid FROM vec_pages)").fetchone()[0]
        if missing:                                     # never drop the only copy of a vector
            db.rollback()
            raise sqlite3.OperationalError(f"{missing} vector(s) could not be moved into vec_pages; "
                                           "nothing was changed")
    db.execute("CREATE TABLE page_embeddings_slim(\n"
               "  page_id INTEGER PRIMARY KEY REFERENCES pages(id) ON DELETE CASCADE,\n"
               "  book_id INTEGER NOT NULL, model TEXT NOT NULL, dim INTEGER NOT NULL,\n"
               "  text_hash TEXT, embedded_at TEXT)")
    db.execute("INSERT INTO page_embeddings_slim SELECT page_id,book_id,model,dim,text_hash,embedded_at "
               "FROM page_embeddings")
    db.execute("DROP TABLE page_embeddings")
    db.execute("ALTER TABLE page_embeddings_slim RENAME TO page_embeddings")
    db.execute("CREATE INDEX IF NOT EXISTS idx_pe_book ON page_embeddings(book_id)")
    db.commit()
    sync_vec(db)
    db.commit()
    return True


def rechunk_vectors(db):
    """One-time: recreates vec_pages / vec_pages_bin with the small chunk_size (DBs built with sqlite-vec's
    default of 1024 reserve ~12 MB per book at 3072 dimensions). Local only, no API calls. All-or-nothing:
    one transaction, and the vector count is verified before it commits. -> True if it rebuilt them."""
    r = db.execute("SELECT sql FROM sqlite_master WHERE name='vec_pages'").fetchone()
    if not r or "chunk_size" in (r[0] or "").lower():
        return False
    if not VEC_OK:
        raise sqlite3.OperationalError("sqlite-vec is required to rebuild the vector tables")
    dim = meta_get(db, "embed_dim")
    if not dim:
        return False
    db.commit()
    db.execute("BEGIN")
    try:
        db.execute("DROP TABLE IF EXISTS vec_pages_stage")
        db.execute("CREATE TABLE vec_pages_stage AS "
                   "SELECT rowid AS pid, embedding AS emb, book_id AS bid FROM vec_pages")
        total = db.execute("SELECT COUNT(*) FROM vec_pages_stage").fetchone()[0]
        db.execute("DROP TABLE vec_pages")
        db.execute("DROP TABLE IF EXISTS vec_pages_bin")
        ensure_vec_table(db, int(dim))
        for pid, emb, bid in db.execute("SELECT pid, emb, bid FROM vec_pages_stage ORDER BY bid, pid").fetchall():
            db.execute("INSERT INTO vec_pages(rowid, embedding, book_id) VALUES(?,?,?)", (pid, emb, bid))
        if db.execute("SELECT COUNT(*) FROM vec_pages").fetchone()[0] != total:
            raise sqlite3.OperationalError("vector count mismatch after the rebuild; nothing was changed")
        db.execute("DROP TABLE vec_pages_stage")
        db.commit()
    except Exception:
        db.rollback()
        raise
    sync_vec(db)                                        # refills vec_pages_bin from vec_pages
    db.commit()
    return True


def slim_database(path, log=print):
    """One-time shrink of an existing database: word boxes -> compressed layout (done by open_db), duplicate
    float vectors removed, vector tables re-chunked, raw_response cleared, then checkpoint + VACUUM.
    No API calls; keep a backup copy first. -> True on success."""
    if not os.path.isfile(path):
        log("Database not found: " + path)
        return False
    before = os.path.getsize(path)
    db, _ = open_vec_db(path) if VEC_OK else open_db(path)
    try:
        has_old = "vector" in [r[1] for r in db.execute("PRAGMA table_info(page_embeddings)")]
        if has_old and not VEC_OK:
            log("sqlite-vec is not installed: the embeddings were left untouched (pip install sqlite-vec).")
        elif has_old and slim_vectors(db):
            log("Embeddings: duplicate float copy removed (vec_pages is now the only vector store).")
        if VEC_OK and rechunk_vectors(db):
            log(f"vec_pages / vec_pages_bin rebuilt with chunk_size {VEC_CHUNK}.")
        n = db.execute("UPDATE pages SET raw_response=NULL WHERE raw_response IS NOT NULL").rowcount
        db.commit()
        db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        db.execute("VACUUM")
    finally:
        db.close()
    log(f"raw_response cleared on {n} pages; {before / 1048576:.1f} MB -> {os.path.getsize(path) / 1048576:.1f} MB")
    return True


def embed_batch(cfg, texts, key):
    """-> (vectors, kind, detail); kind is None | 'quota' | 'auth' | 'rejected' | 'transient'."""
    model = cfg["embed_model"]
    url = f"{cfg['base_url'].rstrip('/')}/models/{model}:batchEmbedContents"
    body = {"requests": [{"model": f"models/{model}", "content": {"parts": [{"text": t}]}} for t in texts]}
    try:
        r = requests.post(url, json=body, timeout=120,
                          headers={"x-goog-api-key": key, "Content-Type": "application/json"})
    except requests.RequestException as e:
        return None, "transient", str(e)
    if r.status_code == 200:
        vecs = [e["values"] for e in r.json().get("embeddings", [])]
        if len(vecs) != len(texts):
            return None, "transient", "embedding count mismatch"
        return vecs, None, ""
    kind = {429: "quota", 401: "auth", 403: "auth", 400: "rejected"}.get(r.status_code, "transient")
    return None, kind, f"HTTP {r.status_code}: {r.text[:200]}"


def embed_input(row, max_chars):
    """Contextualised input: book title and heading path in front of the page text."""
    ctx = " › ".join(x for x in (row["title"], row["h1"], row["h2"], row["h3"]) if x)
    return (ctx + "\n" + (row["text_norm"] or ""))[:max_chars]


def split_keys(text):
    return [k.strip() for k in (text or "").split(",") if k.strip()]


class _AllKeysExhausted(Exception):
    pass


class _EmbedFatal(Exception):
    pass


class _Keys:
    def __init__(self, keys):
        self.keys, self.dead, self.i = list(keys), set(), 0

    def current(self):
        for _ in range(len(self.keys)):
            if self.i not in self.dead:
                return self.keys[self.i]
            self.i = (self.i + 1) % len(self.keys)
        raise _AllKeysExhausted()

    def exhaust(self):
        self.dead.add(self.i)
        self.i = (self.i + 1) % max(1, len(self.keys))


class _SharedKeys(_Keys):
    """Key pool shared by the worker threads. take() hands the live keys out in turn, so concurrent requests are
    spread over all of them. A key that is retired (refused / out of daily quota) or parked (per-minute limit)
    is skipped: the request simply goes to the next usable key."""

    def __init__(self, keys, spread=True):
        super().__init__(keys)
        self.spread = spread              # True: requests are handed the keys in turn; False: one key until it fails
        self.lock = threading.Lock()
        self.cool = {}                    # key index -> time until which the key is parked (or busy)

    def take(self):
        """OCR: -> (key, index) of a usable key. Spread mode: the next one in turn. Sticky mode: the current one,
        and the next only once it is retired or parked. If every live key is parked, the one that frees up first.
        Several requests may share a key. Raises _AllKeysExhausted when every key is retired."""
        with self.lock:
            n, t, free, soonest = len(self.keys), time.time(), None, None
            for step in range(n):
                j = (self.i + step) % n
                if j in self.dead:
                    continue
                until = self.cool.get(j, 0.0)
                if until <= t:
                    free = j
                    break
                if soonest is None or until < self.cool.get(soonest, 0.0):
                    soonest = j
            j = free if free is not None else soonest
            if j is None:
                raise _AllKeysExhausted()
            self.i = (j + 1) % n if self.spread else j
            return self.keys[j], j

    def penalize(self, idx, secs):
        """Spread mode only: a key that answered slowly or not at all sits out for `secs` seconds."""
        if self.spread:
            with self.lock:
                self.cool[idx] = max(self.cool.get(idx, 0.0), time.time() + secs)

    def take_free(self):
        """Embeddings: one request per key at a time. -> (key, index, 0) for a live key that is neither parked nor
        serving a request (it is marked busy until release()); else (None, None, seconds to wait).
        Raises _AllKeysExhausted when every key is retired."""
        with self.lock:
            n, t, soonest = len(self.keys), time.time(), None
            for step in range(n):
                j = (self.i + step) % n
                if j in self.dead:
                    continue
                until = self.cool.get(j, 0.0)
                if until <= t:
                    self.i = (j + 1) % n
                    self.cool[j] = t + 86400.0
                    return self.keys[j], j, 0.0
                soonest = until if soonest is None else min(soonest, until)
            if soonest is None:
                raise _AllKeysExhausted()
            return None, None, max(min(soonest - t, 2.0), 0.05)

    def release(self, idx, pause):
        """The request on this key is over: it is free again after `pause` seconds."""
        with self.lock:
            if idx not in self.dead:
                self.cool[idx] = time.time() + max(pause, 0.0)

    def live(self):
        with self.lock:
            return len(self.keys) - len(self.dead)

    def retire(self, idx):
        """True only for the first worker to report this key (the others just pick up the next one)."""
        with self.lock:
            if idx in self.dead:
                return False
            self.dead.add(idx)
            return True

    def rotate(self, idx, secs=20.0):
        """Per-minute limit: park this key for `secs` seconds; requests go to the other keys meanwhile."""
        with self.lock:
            self.cool[idx] = time.time() + secs


def _retry_delay(txt, default):
    """Seconds Google asks us to wait (retryDelay in a 429 body), capped at 60; `default` when it gives none."""
    m = re.search(r'"retryDelay":\s*"(\d+(?:\.\d+)?)s"', txt)
    return min(float(m.group(1)) + 1, 60.0) if m else default


class EmbedWorker(threading.Thread):
    """Embeds every finished page that has no up-to-date vector (resumable: pages are matched by text hash).
    cfg: db_path, base_url, embed_keys[list], embed_model, embed_batch, embed_sleep, embed_max_chars,
    embed_min_chars, embed_rebuild."""

    def __init__(self, cfg, ui_q, stop_evt):
        super().__init__(daemon=True)
        self.cfg, self.q, self.stop = cfg, ui_q, stop_evt
        self.db = None

    def log(self, msg, level="INFO"):
        self.q.put(("log", level, "[Embeddings] " + msg))
        if self.db is not None:
            try:
                self.db.execute("INSERT INTO ocr_log(ts,book_id,pdf_page,level,message) VALUES(?,?,?,?,?)",
                                (now(), None, None, level, "[Embeddings] " + msg))
            except sqlite3.Error:
                pass

    def ulog(self, msg, level="INFO"):
        """Log from a pool thread: queue only (the DB connection belongs to the main embeddings thread)."""
        self.q.put(("log", level, "[Embeddings] " + msg))

    def embed_batch_task(self, texts, ks, pause):
        """One batch on whichever key is usable and free (runs in a pool thread; one request per key at a time).
        A key that is refused or out of daily quota is retired; one over its per-minute quota is parked for a
        minute; either way the batch goes on to the next usable key. Vectors aligned with texts (None = refused)."""
        tries = parked = 0
        while True:
            if self.stop.is_set():
                raise InterruptedError()
            key, idx, wait = ks.take_free()              # raises _AllKeysExhausted when every key is retired
            if key is None:
                if self.stop.wait(wait):
                    raise InterruptedError()
                continue
            vecs, kind, detail = embed_batch(self.cfg, texts, key)
            if kind is None:
                ks.release(idx, pause)
                return vecs
            tag = f"key #{idx + 1} of {len(ks.keys)}"
            if kind == "quota" and not re.search(r"per ?day", detail, re.I):
                parked += 1
                if parked <= 5:
                    ks.rotate(idx, 65.0)
                    self.ulog(f"{tag} over its per-minute quota: parked for 65 s, using the next key", "WARN")
                    continue
            if kind in ("quota", "auth"):
                if ks.retire(idx):
                    self.ulog(f"{tag} unavailable ({kind}): {detail[:120]}", "WARN")
                continue
            ks.release(idx, 0.0)
            if kind == "rejected":
                if len(texts) == 1:
                    return [None]
                mid = len(texts) // 2
                return self.embed_batch_task(texts[:mid], ks, pause) + self.embed_batch_task(texts[mid:], ks, pause)
            tries += 1
            if tries >= 3:
                raise _EmbedFatal(detail)
            if self.stop.wait(1.5 * tries):
                raise InterruptedError()

    def run(self):
        try:
            c = self.cfg
            if not c["embed_keys"]:
                self.log("no API key: fill 'API keys' in the Embeddings box or the Gemini key above.", "ERROR")
                return
            if not os.path.isfile(c["db_path"]):
                self.log("database not found: " + c["db_path"], "ERROR")
                return
            self.db, warns = open_vec_db(c["db_path"])
            self.db.row_factory = sqlite3.Row
            for w in warns:
                self.log(w, "WARN")
            if slim_vectors(self.db):
                self.log("old vector layout converted (duplicate float copy removed).")
            model = c["embed_model"]
            old_model = meta_get(self.db, "embed_model")
            if c["embed_rebuild"]:
                self.db.execute("DROP TABLE IF EXISTS vec_pages")
                self.db.execute("DROP TABLE IF EXISTS vec_pages_bin")
                self.db.execute("DELETE FROM page_embeddings")
                self.db.execute("DELETE FROM meta WHERE key IN ('embed_dim','embed_model')")
                self.db.commit()
                self.log("rebuild: existing vectors dropped.", "WARN")
            elif old_model and old_model != model:
                self.log(f"the index was built with {old_model} but the model is set to {model}. Use "
                         f"'Rebuild all (API)' to switch models.", "ERROR")
                return
            for note in sync_vec(self.db):
                self.log(note, "WARN")
            self.db.commit()
            have = {r[0]: r[1] for r in self.db.execute("SELECT page_id, text_hash FROM page_embeddings")}
            rows = self.db.execute("""SELECT p.id, p.book_id, p.text_norm, p.h1, p.h2, p.h3, b.title
                                      FROM pages p JOIN books b ON b.id = p.book_id
                                      WHERE p.status = 'done' AND length(p.text_norm) >= ?
                                      ORDER BY p.book_id, p.pdf_page""", (c["embed_min_chars"],)).fetchall()
            todo = []
            for r in rows:
                h = hashlib.sha1(r["text_norm"].encode("utf-8")).hexdigest()
                if have.get(r["id"]) != h:
                    todo.append((r, h))
            self.log(f"{len(todo)} page(s) to embed, {len(rows) - len(todo)} already up to date; model {model}, "
                     f"batches of {c['embed_batch']}, {c['embed_sleep']:g}s pause per key, {len(c['embed_keys'])} key(s), "
                     f"{max(1, int(c.get('embed_workers') or 1))} worker(s).")
            if not todo:
                return
            workers = max(1, int(c.get("embed_workers") or 1))
            ks, i, nxt, skipped = _SharedKeys(c["embed_keys"]), 0, 0, 0
            pending = {}                                  # future -> its batch
            ex = concurrent.futures.ThreadPoolExecutor(max_workers=workers)
            try:
                while nxt < len(todo) or pending:
                    while nxt < len(todo) and len(pending) < workers:
                        if self.stop.is_set():
                            raise InterruptedError()
                        batch = todo[nxt:nxt + c["embed_batch"]]
                        nxt += len(batch)
                        texts = [embed_input(r, c["embed_max_chars"]) for r, _h in batch]
                        pending[ex.submit(self.embed_batch_task, texts, ks, c["embed_sleep"])] = batch
                    done, _ = concurrent.futures.wait(list(pending), return_when=concurrent.futures.FIRST_COMPLETED)
                    for fut in done:                      # every DB write stays on this thread
                        batch = pending.pop(fut)
                        vecs = fut.result()
                        good = [(r, h, v) for (r, h), v in zip(batch, vecs) if v]
                        if good:
                            ensure_vec_table(self.db, len(good[0][2]), model)
                            stamp = now()
                            for r, h, v in good:
                                blob = sqlite_vec.serialize_float32(v)
                                self.db.execute("INSERT OR REPLACE INTO page_embeddings"
                                                "(page_id,book_id,model,dim,text_hash,embedded_at) VALUES(?,?,?,?,?,?)",
                                                (r["id"], r["book_id"], model, len(v), h, stamp))
                                self.db.execute("DELETE FROM vec_pages WHERE rowid=?", (r["id"],))
                                self.db.execute("INSERT INTO vec_pages(rowid, embedding, book_id) VALUES(?,?,?)",
                                                (r["id"], blob, r["book_id"]))
                                try:
                                    self.db.execute("DELETE FROM vec_pages_bin WHERE rowid=?", (r["id"],))
                                    self.db.execute("INSERT INTO vec_pages_bin(rowid, embedding, book_id) "
                                                    "VALUES(?, vec_quantize_binary(?), ?)", (r["id"], blob, r["book_id"]))
                                except sqlite3.OperationalError:
                                    pass                    # no binary index (dimension not a multiple of 8)
                            self.db.commit()
                        i += len(batch)
                        skipped += len(batch) - len(good)
                        self.q.put(("progress", i, len(todo), "Embeddings" + (f" (skipped {skipped})" if skipped else "")))
            finally:
                for f in pending:
                    f.cancel()
                ex.shutdown(wait=True)
            self.log(f"done: {len(todo) - skipped} page(s) embedded" +
                     (f", {skipped} refused by the API" if skipped else "") + ".")
        except InterruptedError:
            self.log("stopped; run again to resume.", "WARN")
        except _AllKeysExhausted:
            self.log("all API keys are exhausted for now (quota or invalid); run again later to resume.", "WARN")
        except (_EmbedFatal, ValueError, sqlite3.Error) as e:
            self.log(f"{e}", "ERROR")
        except Exception:
            self.log(traceback.format_exc(), "ERROR")
        finally:
            if self.db is not None:
                try:
                    self.db.commit()
                    self.db.close()
                except sqlite3.Error:
                    pass
            self.q.put(("done", "embed"))


QUEUE_COLS = ("title", "author", "volume", "toc", "kind", "tocsrc", "volmap", "pair", "category")   # Treeview value order

# Subjects offered in the Category box in Edit metadata (the same names as the library's Category curtain;
# you can still type any other one).
CATEGORIES = ("أصول الفقه", "البلاغة", "التاريخ", "التجويد والقراءات", "التخريج والأطراف",
              "التراجم والطبقات", "التفسير", "الجوامع", "الرقائق والآداب والأذكار",
              "السياسة الشرعية والقضاء", "السيرة النبوية", "شروح الحديث", "الطب", "العقيدة",
              "العلل والسؤلات الحديثية", "علوم أخرى", "علوم الحديث", "علوم الفقه والقواعد الفقهية",
              "علوم القرآن وأصول التفسير", "الغريب والمعاجم", "الفتاوى", "الفرق والردود", "الفقه الحنبلي",
              "الفقه الحنفي", "الفقه الشافعي", "الفقه العام", "الفقه المالكي", "فهارس الكتب والأدلة",
              "كتب السنة", "كتب عامة", "مسائل فقهية", "المنطق")


# ---------------------------------------------------------------------------
# NativeWinEntry -- Arabic-safe text field (Win32 "EDIT" control)
#
# Tk's own Entry draws a partly highlighted string as separate left-to-right
# pieces, which makes Arabic text overlap while it is being selected. A real
# Windows EDIT control lets Windows (Uniscribe) draw the text and the highlight
# together, so partial selection of Arabic text renders correctly.
# make_text_entry() is used for the fields that can contain Arabic; it falls
# back to a normal ttk.Entry if anything about the native control fails.
# ---------------------------------------------------------------------------
if sys.platform == "win32":
    from collections import deque
    from ctypes import wintypes

    LRESULT, UINT_PTR, DWORD_PTR = ctypes.c_ssize_t, ctypes.c_size_t, ctypes.c_size_t
    WPARAM, LPARAM = wintypes.WPARAM, wintypes.LPARAM
    HWND, HDC, HFONT, HBRUSH = wintypes.HWND, wintypes.HDC, wintypes.HFONT, wintypes.HBRUSH
    SUBCLASSPROC = ctypes.WINFUNCTYPE(LRESULT, HWND, wintypes.UINT, WPARAM, LPARAM, UINT_PTR, DWORD_PTR)

    # Private DLL handles, so the argtypes set here never touch ctypes.windll used elsewhere
    _u32, _g32 = ctypes.WinDLL("user32", use_last_error=True), ctypes.WinDLL("gdi32", use_last_error=True)
    _cc32, _k32 = ctypes.WinDLL("comctl32", use_last_error=True), ctypes.WinDLL("kernel32", use_last_error=True)
    _i, _DW, _B, _WS = ctypes.c_int, wintypes.DWORD, wintypes.BOOL, wintypes.LPCWSTR
    for _fn, _args, _res in (
        (_k32.GetModuleHandleW, [_WS], wintypes.HMODULE), (_u32.IsWindow, [HWND], _B),
        (_u32.CreateWindowExW, [_DW, _WS, _WS, _DW, _i, _i, _i, _i, HWND, wintypes.HMENU, wintypes.HINSTANCE, wintypes.LPVOID], HWND),
        (_u32.DestroyWindow, [HWND], _B), (_u32.MoveWindow, [HWND, _i, _i, _i, _i, _B], _B),
        (_u32.LoadCursorW, [wintypes.HINSTANCE, wintypes.LPVOID], wintypes.HANDLE), (_u32.SetCursor, [wintypes.HANDLE], wintypes.HANDLE),
        (_u32.GetMessageTime, [], wintypes.LONG), (_u32.GetDoubleClickTime, [], wintypes.UINT), (_u32.GetSystemMetrics, [_i], _i),
        (_u32.SetFocus, [HWND], HWND), (_u32.GetFocus, [], HWND), (_u32.GetKeyState, [_i], ctypes.c_short),
        (_u32.GetWindowTextLengthW, [HWND], _i), (_u32.GetWindowTextW, [HWND, wintypes.LPWSTR, _i], _i),
        (_u32.SetWindowTextW, [HWND, _WS], _B), (_u32.SendMessageW, [HWND, wintypes.UINT, WPARAM, LPARAM], LRESULT),
        (_u32.GetWindowLongW, [HWND, _i], wintypes.LONG), (_u32.SetWindowLongW, [HWND, _i, wintypes.LONG], wintypes.LONG),
        (_u32.InvalidateRect, [HWND, wintypes.LPVOID, _B], _B), (_g32.DeleteObject, [wintypes.HGDIOBJ], _B),
        (_g32.CreateFontW, [_i] * 5 + [_DW] * 8 + [_WS], HFONT), (_g32.CreateSolidBrush, [_DW], HBRUSH),
        (_g32.SetTextColor, [HDC, _DW], _DW), (_g32.SetBkColor, [HDC, _DW], _DW),
        (_cc32.SetWindowSubclass, [HWND, SUBCLASSPROC, UINT_PTR, DWORD_PTR], _B),
        (_cc32.RemoveWindowSubclass, [HWND, SUBCLASSPROC, UINT_PTR], _B),
        (_cc32.DefSubclassProc, [HWND, wintypes.UINT, WPARAM, LPARAM], LRESULT),
    ):
        _fn.argtypes, _fn.restype = _args, _res

    # WS_CHILD | WS_VISIBLE | WS_CLIPSIBLINGS | ES_AUTOHSCROLL
    WS_EDIT_BASE, GWL_EXSTYLE, WS_EX_RTL_OPTS = 0x54000080, -20, 0x00003000  # RTL_OPTS = WS_EX_RIGHT | WS_EX_RTLREADING
    WM_SETFOCUS, WM_KILLFOCUS, WM_SETFONT, WM_CONTEXTMENU, WM_NCDESTROY = 0x07, 0x08, 0x30, 0x7B, 0x82
    WM_KEYDOWN, WM_CHAR, WM_COMMAND, WM_CTLCOLOREDIT, WM_CTLCOLORSTATIC = 0x100, 0x102, 0x111, 0x133, 0x138
    EM_GETSEL, EM_SETSEL, EM_REPLACESEL, EM_SETMARGINS, EN_CHANGE = 0xB0, 0xB1, 0xC2, 0xD3, 0x300
    VK_LBUTTON, VK_TAB, VK_RETURN, VK_SHIFT, VK_CONTROL, VK_MENU = 0x01, 0x09, 0x0D, 0x10, 0x11, 0x12
    WM_SETCURSOR, HTCLIENT, IDC_IBEAM = 0x20, 1, 32513
    WM_LBUTTONDOWN, WM_LBUTTONDBLCLK, SM_CXDOUBLECLK, SM_CYDOUBLECLK = 0x201, 0x203, 36, 37
    _IBEAM = _u32.LoadCursorW(None, IDC_IBEAM)  # shared system cursor: never needs freeing

    class NativeWinEntry(tk.Frame):
        """Win32 EDIT control inside a themed tk.Frame, with the ttk.Entry methods this app uses."""
        _instances = {}        # EDIT hwnd -> widget, for every live native field
        _click_hooked = False

        def __init__(self, parent, textvariable=None, width=20, font=None,
                     bg=None, fg=None, border_color=None, focus_color=None):
            # Colours come from the app's own TEntry style, so a native field looks like its ttk neighbours
            st = ttk.Style(parent)

            def look(opt, default, *state):
                try:
                    return st.lookup("TEntry", opt, list(state) or None) or default
                except tk.TclError:
                    return default
            bg, fg = bg or look("fieldbackground", "#FFFDF9"), fg or look("foreground", "#2B2620")
            border_color = border_color or look("bordercolor", "#D8C6A8")
            focus_color = focus_color or look("bordercolor", border_color, "focus")
            super().__init__(parent, bg=bg, bd=0, highlightthickness=2,  # ttk's clam entry border is 2px
                             highlightbackground=border_color, highlightcolor=focus_color, takefocus=1, cursor="xterm")
            self._hwnd = self._host_hwnd = self._hfont = self._hbrush = None
            self._border, self._focus_col = border_color, focus_color
            self._var, self._trace_id, self._syncing, self._closed = textvariable, None, False, False
            self._ret_cbs, self._ctx_cbs = [], []
            self._q, self._sync_pending = deque(), False  # work queued by the Win32 handlers
            self._dblclick = None  # (time, x, y) of the last double-click, to recognise a triple-click
            try:
                self._build(width, font, bg, fg)
            except Exception:
                try:
                    self.destroy()
                except tk.TclError:
                    pass
                raise

        def _build(self, width, font, bg, fg):
            if font is None:  # same font a ttk.Entry uses, so the field looks like its neighbours
                actual = tkfont.Font(root=self.winfo_toplevel(), name="TkTextFont", exists=True).actual()
                fam, sz, bold = actual["family"], int(actual["size"]), actual["weight"] == "bold"
            else:
                fam, sz = font[0], int(font[1]) if len(font) > 1 else 10
                bold = any("bold" in str(s).lower() for s in font[2:])
            mf = tkfont.Font(root=self.winfo_toplevel(), family=fam, size=sz, weight="bold" if bold else "normal")
            line_h = mf.metrics("linespace") + 1
            # Outer size = exactly what a ttk.Entry of this width asks for, so rows line up with the old fields
            try:
                probe = ttk.Entry(self.master, width=int(width))
                out_w, out_h = probe.winfo_reqwidth(), probe.winfo_reqheight()
                probe.destroy()
            except tk.TclError:
                out_w, out_h = max(6, mf.measure("0")) * int(width) + 12, line_h + 5
            req_w = max(40, out_w - 4)
            self.configure(width=out_w, height=out_h)
            self.pack_propagate(False)
            self._host = tk.Frame(self, bg=bg, width=req_w, height=line_h, bd=0, highlightthickness=0, takefocus=0, cursor="xterm")
            self._host.pack(fill="x", expand=True)  # fixed height, centred vertically; EDIT fills it

            self._fg_ref, self._bg_ref = self._colorref(fg), self._colorref(bg)
            self._hbrush = _g32.CreateSolidBrush(self._bg_ref)
            px_h = sz if sz < 0 else -max(1, int(round(sz * self.winfo_fpixels("1i") / 72.0)))  # sz<0 means pixels
            self._hfont = _g32.CreateFontW(px_h, 0, 0, 0, 700 if bold else 400, 0, 0, 0, 1, 0, 0, 5, 0, fam)
            self._host_hwnd = self._host.winfo_id()
            self._hwnd = _u32.CreateWindowExW(0, "EDIT", "", WS_EDIT_BASE, 0, 0, req_w, line_h,
                                              self._host_hwnd, None, _k32.GetModuleHandleW(None), None)
            if not self._hwnd:
                raise OSError("could not create the native EDIT control")
            _u32.SendMessageW(self._hwnd, WM_SETFONT, self._hfont, 1)
            _u32.SendMessageW(self._hwnd, EM_SETMARGINS, 3, (2 << 16) | 2)

            self._e_proc, self._h_proc = SUBCLASSPROC(self._on_edit_msg), SUBCLASSPROC(self._on_host_msg)
            if not (_cc32.SetWindowSubclass(self._hwnd, self._e_proc, 1, 0)
                    and _cc32.SetWindowSubclass(self._host_hwnd, self._h_proc, 2, 0)):
                raise OSError("could not subclass the native EDIT control")
            if self._var is not None:
                if self._var.get():
                    _u32.SetWindowTextW(self._hwnd, str(self._var.get()))
                self._trace_id = self._var.trace_add("write", self._on_var_write)

            self._host.bind("<Configure>", lambda e: self._valid() and _u32.MoveWindow(
                self._hwnd, 0, 0, max(1, e.width), max(1, e.height), True))
            super().bind("<FocusIn>", lambda _e: self.after_idle(self.focus_set))
            super().bind("<Button-1>", lambda _e: self.focus_set())
            super().bind("<Destroy>", self._on_destroy)
            self.after(15, self._poll)
            NativeWinEntry._instances[self._hwnd] = self
            if not NativeWinEntry._click_hooked:  # one app-wide hook, installed by the first native field
                NativeWinEntry._click_hooked = True
                self.bind_all("<ButtonPress>", NativeWinEntry._on_any_click, add="+")

        # ---- helpers -------------------------------------------------------
        def _valid(self):
            return bool(self._hwnd and _u32.IsWindow(self._hwnd))

        def _colorref(self, c):
            r, g, b = (v >> 8 for v in self.winfo_rgb(c))
            return r | (g << 8) | (b << 16)

        # Windows counts UTF-16 units, Python counts code points; convert between them
        @staticmethod
        def _py_to_u16(t, idx):
            return len(t[:max(0, min(idx, len(t)))].encode("utf-16-le")) // 2

        @staticmethod
        def _u16_to_py(t, u16):
            raw = t.encode("utf-16-le")
            return 0 if u16 <= 0 else len(raw[:min(u16 * 2, len(raw))].decode("utf-16-le", errors="ignore"))

        def _raw_sel(self):
            s, e = wintypes.DWORD(0), wintypes.DWORD(0)
            if self._valid():
                _u32.SendMessageW(self._hwnd, EM_GETSEL, ctypes.addressof(s), ctypes.addressof(e))
            return int(s.value), int(e.value)

        def _resolve(self, idx, t=None):
            t = self.get() if t is None else t
            if isinstance(idx, int) or str(idx).lstrip("-").isdigit():
                return max(0, min(int(idx), len(t)))
            s, (u_s, u_e) = str(idx), self._raw_sel()
            if s == str(tk.END):
                return len(t)
            if s == str(tk.INSERT):
                return self._u16_to_py(t, u_e)
            if s in (str(tk.SEL_FIRST), str(tk.SEL_LAST)) and u_s != u_e:
                return self._u16_to_py(t, min(u_s, u_e) if s == str(tk.SEL_FIRST) else max(u_s, u_e))
            raise tk.TclError(f'bad entry index "{idx}"')

        # ---- Win32 message handling ---------------------------------------
        # These run INSIDE Windows/Tcl message dispatch. Calling back into Tk from here (after, configure,
        # variable access, winfo_*) crashes Python ("PyEval_RestoreThread: NULL tstate"), so the handlers only
        # use Win32 calls and queue everything else for _poll(), which runs as an ordinary Tk timer callback.
        # They return None to let Windows handle the message normally; exceptions are swallowed so a bug
        # can never block typing or mouse input.
        def _on_host_msg(self, hwnd, msg, wp, lp, _uid, _ref):
            try:
                r = self._host_msg(hwnd, msg, wp, lp)
            except Exception:
                r = None
            return _cc32.DefSubclassProc(hwnd, msg, wp, lp) if r is None else r

        def _on_edit_msg(self, hwnd, msg, wp, lp, _uid, _ref):
            try:
                r = self._edit_msg(hwnd, msg, wp, lp)
            except Exception:
                r = None
            return _cc32.DefSubclassProc(hwnd, msg, wp, lp) if r is None else r

        def _host_msg(self, hwnd, msg, wp, lp):
            if msg in (WM_CTLCOLOREDIT, WM_CTLCOLORSTATIC) and lp == self._hwnd:
                _g32.SetTextColor(wp, self._fg_ref)
                _g32.SetBkColor(wp, self._bg_ref)
                return self._hbrush
            if msg == WM_COMMAND and lp == self._hwnd and ((wp >> 16) & 0xFFFF) == EN_CHANGE:
                self._queue("sync")
            elif msg == WM_NCDESTROY:
                _cc32.RemoveWindowSubclass(hwnd, self._h_proc, 2)
            return None

        def _queue(self, kind, *args):
            if kind == "sync":
                if self._sync_pending:
                    return
                self._sync_pending = True
            self._q.append((kind, args))

        def _edit_msg(self, hwnd, msg, wp, lp):
            if msg in (WM_SETFOCUS, WM_KILLFOCUS):
                self._queue("focus", msg == WM_SETFOCUS)
            elif msg == WM_KEYDOWN:
                ctrl, alt, shift = (bool(_u32.GetKeyState(k) & 0x8000) for k in (VK_CONTROL, VK_MENU, VK_SHIFT))
                if wp == ord("A") and ctrl and not alt:  # Ctrl+A = select all (plain EDIT lacks it)
                    _u32.SendMessageW(hwnd, EM_SETSEL, 0, -1)
                    return 0
                if wp == VK_RETURN:
                    self._queue("return")
                    return 0
                if wp == VK_TAB and not ctrl and not alt:
                    self._queue("tab", shift)
                    return 0
            elif msg == WM_LBUTTONDBLCLK:  # Windows selects the word; remember when/where for a possible 3rd click
                self._dblclick = (_u32.GetMessageTime() & 0xFFFFFFFF, ctypes.c_short(lp & 0xFFFF).value,
                                  ctypes.c_short((lp >> 16) & 0xFFFF).value)
            elif msg == WM_LBUTTONDOWN and self._dblclick:  # 3rd click in quick succession = select all, like Tk's Entry
                t0, x0, y0 = self._dblclick
                self._dblclick = None
                x, y = ctypes.c_short(lp & 0xFFFF).value, ctypes.c_short((lp >> 16) & 0xFFFF).value
                if ((_u32.GetMessageTime() & 0xFFFFFFFF) - t0) & 0xFFFFFFFF <= _u32.GetDoubleClickTime() \
                        and abs(x - x0) <= _u32.GetSystemMetrics(SM_CXDOUBLECLK) and abs(y - y0) <= _u32.GetSystemMetrics(SM_CYDOUBLECLK):
                    _u32.SendMessageW(hwnd, EM_SETSEL, 0, -1)
                    return 0
            elif msg == WM_SETCURSOR and (lp & 0xFFFF) == HTCLIENT and _IBEAM:  # also sent while drag-selecting
                _u32.SetCursor(_IBEAM)
                return 1
            elif msg == WM_CHAR and wp in (0x0D, 0x09, 0x01):  # swallow Enter/Tab/Ctrl+A so Windows doesn't beep
                return 0
            elif msg == WM_CONTEXTMENU and self._ctx_cbs:
                # lp == -1: opened from the keyboard (Menu key / Shift+F10); position worked out later
                pos = None if lp == -1 else (ctypes.c_short(lp & 0xFFFF).value, ctypes.c_short((lp >> 16) & 0xFFFF).value)
                self._queue("context", pos)
                return 0
            elif msg == WM_NCDESTROY:
                _cc32.RemoveWindowSubclass(hwnd, self._e_proc, 1)
            return None

        def _poll(self):
            if self._closed:
                return
            while self._q:
                kind, args = self._q.popleft()
                try:
                    getattr(self, "_do_" + kind)(*args)
                except Exception:
                    pass  # one failing action must not stop the others
            try:
                self.after(15, self._poll)
            except tk.TclError:
                pass

        def _do_sync(self):
            self._sync_pending = False
            self._sync_var(to_var=True)

        def _do_focus(self, gained):
            self.configure(highlightbackground=self._focus_col if gained else self._border)
            if gained:
                self._claim_tk_focus()

        def _do_return(self):
            for cb in list(self._ret_cbs):
                cb(SimpleNamespace(widget=self, keysym="Return"))

        def _do_tab(self, back):
            self._step_tab(back)

        def _do_context(self, pos):
            x, y = pos if pos else (self.winfo_rootx() + 12, self.winfo_rooty() + self.winfo_height())
            for cb in list(self._ctx_cbs):
                cb(SimpleNamespace(widget=self, x_root=x, y_root=y))

        # ---- focus ---------------------------------------------------------
        def focus_set(self):
            if self._valid():
                _u32.SetFocus(self._hwnd)

        focus = focus_set

        def _claim_tk_focus(self):
            # A mouse click gives Windows focus to the EDIT without telling Tk. Tell Tk too, so the
            # previously focused Tk field loses its caret and clicking it again works normally.
            if self._closed or not self._valid():
                return
            try:
                if _u32.GetKeyState(VK_LBUTTON) & 0x8000:  # mouse still down: don't disturb a drag-select
                    self.after(40, self._claim_tk_focus)
                elif _u32.GetFocus() == self._hwnd and self.focus_get() is not self:
                    tk.Misc.focus_set(self)  # Tk-level focus; the <FocusIn> binding hands it back to the EDIT
            except (tk.TclError, KeyError):
                pass

        @staticmethod
        def _on_any_click(event):
            # While an EDIT holds the real Windows focus, Tk's own click-to-focus on a normal Tk widget does not
            # take it away (Tk only moves focus when it thinks its own window has it). So after any click on a
            # non-native widget, hand real focus back to whichever widget Tk has chosen for that window.
            try:
                if _u32.GetFocus() not in NativeWinEntry._instances:
                    return
                w = event.widget
                if isinstance(w, NativeWinEntry) or isinstance(getattr(w, "master", None), NativeWinEntry):
                    return  # click on a native field's own border/padding
                top = w.winfo_toplevel()
                target = w.nametowidget(w.tk.call("focus", "-lastfor", top))
                _u32.SetFocus(top.winfo_id())  # real focus onto a Tk window, so Tk will now act on its focus change
                if isinstance(target, NativeWinEntry):
                    target.focus_set()
                elif target is not top:
                    target.focus_force()
            except (tk.TclError, KeyError, AttributeError):
                pass

        def _step_tab(self, back):
            nxt = self.tk_focusPrev() if back else self.tk_focusNext()
            if nxt is not None:
                _u32.SetFocus(self.winfo_toplevel().winfo_id())
                nxt.focus_set()

        # ---- StringVar sync --------------------------------------------------
        def _sync_var(self, to_var):
            if self._var is None or self._syncing:
                return
            self._syncing = True
            try:
                if to_var:
                    self._var.set(self.get())
                elif self._valid() and (val := str(self._var.get())) != self.get():
                    _u32.SetWindowTextW(self._hwnd, val)
            finally:
                self._syncing = False

        def _on_var_write(self, *_):
            self._sync_var(to_var=False)

        # ---- ttk.Entry-compatible API -------------------------------------------
        def get(self):
            if not self._valid():
                return self._var.get() if self._var is not None else ""
            if (n := _u32.GetWindowTextLengthW(self._hwnd)) <= 0:
                return ""
            buf = ctypes.create_unicode_buffer(n + 1)
            _u32.GetWindowTextW(self._hwnd, buf, n + 1)
            return buf.value

        def insert(self, index, string):
            if string and self._valid():
                pos = self._py_to_u16(t := self.get(), self._resolve(index, t))
                buf = ctypes.create_unicode_buffer(str(string).replace("\r\n", " ").replace("\n", " ").replace("\r", " "))
                _u32.SendMessageW(self._hwnd, EM_SETSEL, pos, pos)
                _u32.SendMessageW(self._hwnd, EM_REPLACESEL, 1, ctypes.addressof(buf))
                self._sync_var(to_var=True)

        def delete(self, first, last=None):
            if not self._valid():
                return
            t = self.get()
            s = self._resolve(first, t)
            e = self._resolve(last, t) if last is not None else s + 1
            if s >= e:
                return
            if s == 0 and e >= len(t):
                _u32.SetWindowTextW(self._hwnd, "")
            else:
                empty = ctypes.create_unicode_buffer("")
                _u32.SendMessageW(self._hwnd, EM_SETSEL, self._py_to_u16(t, s), self._py_to_u16(t, e))
                _u32.SendMessageW(self._hwnd, EM_REPLACESEL, 1, ctypes.addressof(empty))
            self._sync_var(to_var=True)

        def index(self, idx):
            return self._resolve(idx)

        def icursor(self, idx):
            self.selection_range(idx, idx)

        def selection_present(self):
            s, e = self._raw_sel()
            return s != e

        def selection_range(self, start, end):
            if self._valid():
                t = self.get()
                _u32.SendMessageW(self._hwnd, EM_SETSEL, self._py_to_u16(t, self._resolve(start, t)),
                                  self._py_to_u16(t, self._resolve(end, t)))

        def selection_clear(self):
            self.icursor(tk.INSERT)

        def bind(self, sequence=None, func=None, add=None):
            # <Return> and <Button-3> come from the EDIT control, not from Tk, so they are routed here
            cbs = self._ret_cbs if sequence in ("<Return>", "<KP_Enter>") else self._ctx_cbs if sequence == "<Button-3>" else None
            if cbs is not None and callable(func):
                if not add:
                    cbs.clear()
                cbs.append(func)
                return None
            return super().bind(sequence=sequence, func=func, add=add)

        # ---- cleanup ---------------------------------------------------------
        def _on_destroy(self, event):
            if event.widget is not self or self._closed:
                return
            self._closed = True
            NativeWinEntry._instances.pop(self._hwnd, None)
            if self._var is not None and self._trace_id is not None:
                try:
                    self._var.trace_remove("write", self._trace_id)
                except tk.TclError:
                    pass
            if self._valid():
                _cc32.RemoveWindowSubclass(self._hwnd, self._e_proc, 1)
                _u32.DestroyWindow(self._hwnd)
            if self._host_hwnd and _u32.IsWindow(self._host_hwnd):
                _cc32.RemoveWindowSubclass(self._host_hwnd, self._h_proc, 2)
            for obj in (self._hfont, self._hbrush):
                if obj:
                    _g32.DeleteObject(obj)
            self._hwnd = self._host_hwnd = self._hfont = self._hbrush = None


def make_text_entry(parent, textvariable=None, width=20):
    """Arabic-safe entry field on Windows; a plain ttk.Entry anywhere else or if the native control fails."""
    if sys.platform == "win32":
        try:
            return NativeWinEntry(parent, textvariable=textvariable, width=width)
        except Exception:
            pass
    return ttk.Entry(parent, textvariable=textvariable, width=width)


# ---- editing support: keyboard shortcuts, right-click menu, selectable labels --------------------------------------
_EDIT_CLASSES = ("TEntry", "Entry", "TCombobox", "TSpinbox", "Spinbox", "Text")
_undo_hist = {}


def _w_editable(w):
    try:
        return str(w.cget("state")) == "normal"
    except tk.TclError:
        return True


def _w_selected(w):
    """Selected text of an entry / text widget (also works for masked key fields)."""
    try:
        if isinstance(w, tk.Text):
            return w.get("sel.first", "sel.last")
        if w.selection_present():
            return w.get()[w.index("sel.first"):w.index("sel.last")]
    except tk.TclError:
        pass
    return ""


def _w_delete_selection(w):
    try:
        if isinstance(w, tk.Text):
            if w.tag_ranges("sel"):
                w.delete("sel.first", "sel.last")
        elif w.selection_present():
            w.delete("sel.first", "sel.last")
    except tk.TclError:
        pass


def _hist_for(w):
    h = _undo_hist.get(str(w))
    if h is None:
        h = _undo_hist[str(w)] = {"v": [w.get()], "r": [], "t": 0.0}
    return h


def _record(w, step=False):
    """Remembers the field's value for undo; typing within 0.8 s counts as one step (cut / paste are always their own)."""
    if isinstance(w, tk.Text) or not _w_editable(w):
        return
    try:
        cur = w.get()
    except tk.TclError:
        return
    h = _hist_for(w)
    if cur == h["v"][-1]:
        return
    now = time.time()
    if not step and now - h["t"] < 0.8 and len(h["v"]) > 1:
        h["v"][-1] = cur
    else:
        h["v"].append(cur)
    h["t"], h["r"] = (0.0 if step else now), []
    del h["v"][:-200]


def _on_focus_in(event):
    w = event.widget
    try:
        if isinstance(w, tk.Text):
            if not int(w.cget("undo")):
                w.configure(undo=True, maxundo=200)
        else:
            h = _undo_hist.get(str(w))
            cur = w.get()
            if h is None or h["v"][-1] != cur:        # first visit, or changed by the program meanwhile
                _undo_hist[str(w)] = {"v": [cur], "r": [], "t": 0.0}
    except tk.TclError:
        pass


def _w_copy(w):
    t = _w_selected(w)
    if t:
        w.clipboard_clear()
        w.clipboard_append(t)
    return "break"


def _w_cut(w):
    t = _w_selected(w)
    if not t:
        return "break"
    w.clipboard_clear()
    w.clipboard_append(t)
    if _w_editable(w):
        _record(w)
        _w_delete_selection(w)
        _record(w, True)
    return "break"


def _w_paste(w):
    if not _w_editable(w):
        return "break"
    try:
        t = w.clipboard_get()
    except tk.TclError:
        return "break"
    if not isinstance(w, tk.Text) and ("\n" in t or "\r" in t):
        t = t.replace("\r", "").replace("\n", " ").strip()       # one-line fields: no line breaks
    _record(w)
    _w_delete_selection(w)
    w.insert("insert", t)
    if isinstance(w, tk.Text):
        w.see("insert")
        w.edit_separator()
    else:
        _record(w, True)
    return "break"


def _w_select_all(w):
    try:
        if isinstance(w, tk.Text):
            w.tag_add("sel", "1.0", "end-1c")
        else:
            w.selection_range(0, "end")
            w.icursor("end")
    except tk.TclError:
        pass
    return "break"


def _w_undo(w, redo=False):
    if isinstance(w, tk.Text):
        try:
            (w.edit_redo if redo else w.edit_undo)()
        except tk.TclError:
            pass
        return "break"
    if not _w_editable(w):
        return "break"
    _record(w)
    h = _hist_for(w)
    if redo:
        if not h["r"]:
            return "break"
        h["v"].append(h["r"].pop())
    else:
        if len(h["v"]) < 2:
            return "break"
        h["r"].append(h["v"].pop())
    h["t"] = 0.0
    w.delete(0, "end")
    w.insert(0, h["v"][-1])
    w.icursor("end")
    return "break"


def _w_menu(event):
    """Right-click menu: appears exactly where the mouse was clicked."""
    w = event.widget
    try:
        w.focus_set()
    except tk.TclError:
        pass
    sel, ed = bool(_w_selected(w)), _w_editable(w)
    try:
        clip = bool(w.clipboard_get())
    except tk.TclError:
        clip = False
    m = tk.Menu(w, tearoff=0)
    m.add_command(label="Cut", command=lambda: _w_cut(w), state="normal" if (sel and ed) else "disabled")
    m.add_command(label="Copy", command=lambda: _w_copy(w), state="normal" if sel else "disabled")
    m.add_command(label="Paste", command=lambda: _w_paste(w), state="normal" if (ed and clip) else "disabled")
    m.add_separator()
    m.add_command(label="Select all", command=lambda: _w_select_all(w))
    try:
        m.tk_popup(event.x_root, event.y_root)
    finally:
        m.grab_release()
    w.after(300, m.destroy)
    return "break"


_CTRL_KEYCODES = {67: "copy", 86: "paste", 88: "cut", 65: "all", 90: "undo", 89: "redo"}   # Windows virtual keys


def _w_ctrl_keycode(event):
    """Ctrl+C/V/X/A/Z/Y with a non-Latin keyboard layout (e.g. Arabic): the shortcut is recognised by key position."""
    if sys.platform != "win32":
        return None
    act = _CTRL_KEYCODES.get(event.keycode)
    if not act or event.keysym.lower() in ("c", "v", "x", "a", "z", "y"):    # Latin layout: class bindings handle it
        return None
    w = event.widget
    try:
        if w.winfo_class() not in _EDIT_CLASSES:
            return None
    except Exception:
        return None
    {"copy": _w_copy, "paste": _w_paste, "cut": _w_cut, "all": _w_select_all,
     "undo": _w_undo, "redo": lambda x: _w_undo(x, True)}[act](w)
    return "break"


_SEL_FONTS = {}


class SelLabel(ttk.Entry):
    """Drop-in for ttk.Label whose text can be selected with the mouse and copied (Ctrl+C or right-click)."""
    _JUSTIFY = {"w": "left", "nw": "left", "sw": "left", "e": "right", "ne": "right", "se": "right",
                "center": "center", "n": "center", "s": "center"}
    _DROP = ("wraplength", "compound", "image", "padding", "relief", "borderwidth", "underline", "cursor")

    def __init__(self, master=None, **kw):
        text = kw.pop("text", "")
        self._var = kw.pop("textvariable", None) or tk.StringVar(master=master, value=text)
        anchor = kw.pop("anchor", None)
        for k in self._DROP:
            kw.pop(k, None)
        if anchor and "justify" not in kw:
            kw["justify"] = self._JUSTIFY.get(str(anchor), "left")
        self._auto_w = "width" not in kw
        kw.setdefault("style", "Sel.TEntry")
        super().__init__(master, textvariable=self._var, state="readonly", takefocus=0, **kw)
        self._var.trace_add("write", lambda *_: self._fit())
        self._fit()

    def _fit(self):
        """Width that fits the text, measured in the label's own font (like a normal label)."""
        if self._auto_w:
            try:
                spec = ttk.Style(self).lookup("Sel.TEntry", "font") or "TkDefaultFont"
                f = _SEL_FONTS.get(spec) or _SEL_FONTS.setdefault(spec, tkfont.Font(root=self, font=spec))
                n = -(-f.measure(self._var.get()) // max(f.measure("0"), 1))        # ceil, in '0' widths
                ttk.Entry.configure(self, width=max(n, 1))
            except tk.TclError:
                pass

    def configure(self, cnf=None, **kw):
        if cnf:
            kw.update(cnf)
        if not kw:
            return super().configure()
        if "text" in kw:
            self._var.set(kw.pop("text"))
        if "anchor" in kw:
            kw["justify"] = self._JUSTIFY.get(str(kw.pop("anchor")), "left")
        if "width" in kw:
            self._auto_w = False
        for k in self._DROP:
            kw.pop(k, None)
        if kw:
            super().configure(**kw)
        return None

    config = configure

    def cget(self, key):
        return self._var.get() if key == "text" else super().cget(key)

    __getitem__ = cget

    def __setitem__(self, key, value):
        self.configure(**{key: value})


class SelDialogLabel(SelLabel):
    """Selectable label for the plain prompt boxes of tkinter.simpledialog: takes the colour of the box it sits in."""
    def __init__(self, master=None, **kw):
        try:
            bg = str(master.cget("background"))
        except (tk.TclError, AttributeError):
            bg = ""
        if bg and "style" not in kw:
            name = "D" + "".join(c for c in bg if c.isalnum()) + ".Sel.TEntry"
            st = ttk.Style(master)
            flat = [("readonly", bg), ("disabled", bg), ("!disabled", bg)]
            st.configure(name, fieldbackground=bg, background=bg)
            st.map(name, fieldbackground=flat, background=flat, readonlybackground=flat)
            kw["style"] = name
        super().__init__(master, **kw)


def install_edit_support(root, style, bg, fg, sel_bg):
    """Clipboard / undo shortcuts and a right-click menu for every entry and text box (also in dialogs), and
    labels whose text can be selected and copied. Call once, after the theme and before the widgets are built."""
    style.layout("Sel.TEntry", [("Entry.padding", {"sticky": "nswe", "children": [
        ("Entry.textarea", {"sticky": "nswe"})]})])
    style.configure("Sel.TEntry", fieldbackground=bg, background=bg, foreground=fg, padding=0, borderwidth=0,
                    insertwidth=0, selectbackground=sel_bg, selectforeground=fg)
    flat = [("readonly", bg), ("disabled", bg), ("!disabled", bg)]
    style.map("Sel.TEntry", fieldbackground=flat, background=flat, readonlybackground=flat,
              foreground=[("readonly", fg), ("disabled", fg)])
    style.configure("Sel.TEntry", font=style.lookup("TLabel", "font") or style.lookup(".", "font") or "TkDefaultFont")
    ttk.Label = SelLabel
    simpledialog.Label = SelDialogLabel
    for cls in _EDIT_CLASSES:
        root.bind_class(cls, "<<Copy>>", lambda e: _w_copy(e.widget))
        root.bind_class(cls, "<<Cut>>", lambda e: _w_cut(e.widget))
        root.bind_class(cls, "<<Paste>>", lambda e: _w_paste(e.widget))
        for k in ("a", "A"):
            root.bind_class(cls, f"<Control-Key-{k}>", lambda e: _w_select_all(e.widget))
        for k in ("z", "Z"):
            root.bind_class(cls, f"<Control-Key-{k}>", lambda e: _w_undo(e.widget, bool(e.state & 1)))
        for k in ("y", "Y"):
            root.bind_class(cls, f"<Control-Key-{k}>", lambda e: _w_undo(e.widget, True))
        root.bind_class(cls, "<Button-3>", _w_menu)
        root.bind_class(cls, "<KeyRelease>", lambda e: _record(e.widget), add="+")
        root.bind_class(cls, "<FocusIn>", _on_focus_in, add="+")
    root.bind_class("Text", "<Button-1>", lambda e: e.widget.focus_set(), add="+")
    root.bind_all("<Control-KeyPress>", _w_ctrl_keycode, add="+")


class App:
    def __init__(self):
        self.dnd = None                      # 'tkdnd' | 'windnd' | None (drag & drop backend actually in use)
        self.root = None
        if TkinterDnD is not None:
            try:
                self.root = TkinterDnD.Tk()
                self.dnd = "tkdnd"
            except Exception:                # tkdnd native library did not load: drop the half-made window
                stray = getattr(tk, "_default_root", None)
                if stray is not None:
                    try:
                        stray.destroy()
                    except Exception:
                        pass
                self.root = None
        if self.root is None:
            self.root = tk.Tk()
            if windnd is not None:
                self.dnd = "windnd"
        self.root.title("Gemini OCR Pipeline")
        self.root.geometry("980x920")
        self.apply_theme()
        self.q = queue.Queue()
        self.worker = None
        self.stop_evt = threading.Event()
        self.chain_files = None   # queued files for a Tesseract pass after the Gemini pass
        self.chain_embed = None   # embeddings config to run after the Gemini / Tesseract pass
        self.run_files, self.run_passes, self.run_min = [], set(), 40   # for the end-of-run summary
        cfg = self.load_cfg()
        self.models = load_model_list()

        def sv(k, d):
            return tk.StringVar(value=str(cfg.get(k, d)))

        self.v_key = tk.StringVar(value=cfg.get("api_key") or os.environ.get("GEMINI_API_KEY", ""))
        self.v_remember = tk.BooleanVar(value=bool(cfg.get("api_key") or cfg.get("embed_keys")))
        self.v_url = sv("base_url", DEFAULT_URL)
        self.v_model = sv("model", "gemini-2.5-flash")
        self.v_rotate = tk.BooleanVar(value=bool(cfg.get("rotate")))
        self.v_spread = tk.BooleanVar(value=bool(cfg.get("spread_keys")))
        self.v_db = sv("db_path", os.path.join(APP_DIR, "ocr_library.db"))
        self.v_dpi = sv("dpi", 200)
        self.v_delay = sv("delay", 6)
        self.v_retries = sv("retries", 4)
        self.v_think = sv("think", "")
        self.v_imgfmt = sv("img_fmt", "png")
        self.v_workers = sv("workers", 3)
        self.v_maxtok = sv("max_tokens", 8192)
        self.v_start = sv("start", "")
        self.v_end = sv("end", "")
        self.v_cap = sv("cap", 0)
        # Tesseract pass
        self.v_tpath = sv("tess_path", "")
        self.v_tdata = sv("tess_data", "")
        self.v_tlang = sv("tess_lang", "ara")
        self.v_tdpi = sv("tess_dpi", 200)
        self.v_tpsm = sv("tess_psm", 3)
        self.v_tworkers = sv("tess_workers", max(1, min(3, (os.cpu_count() or 2) - 1)))
        self.v_tforce = tk.BooleanVar(value=False)
        self.v_tafter = tk.BooleanVar(value=bool(cfg.get("tess_after", False)))
        # Embeddings
        self.v_ekeys = tk.StringVar(value=cfg.get("embed_keys", ""))
        self.v_emodel = sv("embed_model", "gemini-embedding-2")
        self.v_ebatch = sv("embed_batch", 100)
        self.v_esleep = sv("embed_sleep", 60)
        self.v_emax = sv("embed_max_chars", 4000)
        self.v_emin = sv("embed_min_chars", 40)
        self.v_eworkers = sv("embed_workers", 1)
        self.v_eafter = tk.BooleanVar(value=bool(cfg.get("embed_after", False)))
        self.prompt_text = cfg["prompt"] if (cfg.get("prompt") and cfg.get("prompt_rev") == PROMPT_REV) else DEFAULT_PROMPT
        self.build()
        self.setup_dnd()
        self.restore_files(cfg.get("files"))
        self.root.protocol("WM_DELETE_WINDOW", self.on_close)
        self.root.after(150, self.poll)

    # -- theme (cosmetic only): teal + orange ---------------------------------
    def apply_theme(self):
        bg, panel = "#eef7f6", "#ffffff"
        teal_d, teal, teal_l = "#0b5d5e", "#14919b", "#bfe6e4"
        or_d, orange, or_l = "#c2570c", "#f28c28", "#ffd9b0"
        r = self.root
        r.configure(bg=bg)
        s = ttk.Style(r)
        try:
            s.theme_use("clam")
        except tk.TclError:
            pass
        s.configure(".", background=bg, foreground="#12383a", font=("Segoe UI", 9))
        s.configure("TFrame", background=bg)
        s.configure("TLabel", background=bg, foreground="#12383a")
        s.configure("TLabelframe", background=bg, bordercolor=teal, relief="solid")
        s.configure("TLabelframe.Label", background=bg, foreground=teal_d, font=("Segoe UI", 9, "bold"))
        s.configure("TButton", background=teal, foreground="#ffffff", bordercolor=teal_d,
                    focuscolor=orange, padding=(10, 4))
        s.map("TButton", background=[("disabled", "#b5cfce"), ("pressed", or_d), ("active", orange)],
              foreground=[("disabled", "#6f8c8b")])
        s.configure("TEntry", fieldbackground=panel, bordercolor=teal_l, lightcolor=teal_l,
                    darkcolor=teal_l, insertcolor=teal_d)
        s.map("TEntry", bordercolor=[("focus", orange)], lightcolor=[("focus", orange)])
        s.configure("TCheckbutton", background=bg, foreground="#12383a")
        s.map("TCheckbutton", background=[("active", bg)], indicatorcolor=[("selected", orange)])
        s.configure("Treeview", background=panel, fieldbackground=panel, foreground="#12383a",
                    bordercolor=teal_l, rowheight=22)
        s.map("Treeview", background=[("selected", orange)], foreground=[("selected", "#ffffff")])
        s.configure("Treeview.Heading", background=teal_d, foreground="#ffffff", relief="flat",
                    font=("Segoe UI", 9, "bold"))
        s.map("Treeview.Heading", background=[("active", teal)])
        s.configure("Horizontal.TProgressbar", background=orange, troughcolor=teal_l,
                    bordercolor=teal, lightcolor=orange, darkcolor=or_d)
        s.configure("Vertical.TScrollbar", background=teal, troughcolor=teal_l, bordercolor=teal_l,
                    arrowcolor="#ffffff")
        install_edit_support(r, s, bg, "#12383a", or_l)
        self._txt_style = {"background": "#fbfefd", "foreground": "#12383a", "insertbackground": teal_d,
                           "selectbackground": or_l, "selectforeground": "#12383a",
                           "highlightthickness": 1, "highlightbackground": teal_l,
                           "highlightcolor": orange, "relief": "flat"}

    # -- layout --------------------------------------------------------------
    def build(self):
        r = self.root
        pad = {"padx": 6, "pady": 3}

        f = ttk.LabelFrame(r, text="Gemini")
        f.pack(fill="x", **pad)
        f.columnconfigure(1, weight=1)
        ttk.Label(f, text="API key").grid(row=0, column=0, sticky="w", **pad)
        ttk.Entry(f, textvariable=self.v_key, show="•").grid(row=0, column=1, sticky="ew", **pad)
        ttk.Checkbutton(f, text="Remember key (plain text in config)", variable=self.v_remember
                        ).grid(row=0, column=2, sticky="w", **pad)
        ttk.Label(f, text="Base URL").grid(row=1, column=0, sticky="w", **pad)
        ttk.Entry(f, textvariable=self.v_url).grid(row=1, column=1, sticky="ew", **pad)
        mrow = ttk.Frame(f)
        mrow.grid(row=1, column=2, sticky="w")
        ttk.Label(mrow, text="Model").pack(side="left", **pad)
        self.cb_model = ttk.Combobox(mrow, textvariable=self.v_model, values=self.model_choices(),
                                     state="readonly", width=24)
        self.cb_model.pack(side="left", **pad)
        self.cb_model.bind("<<ComboboxSelected>>", self.on_model_pick)
        ttk.Checkbutton(mrow, text="Rotate", variable=self.v_rotate).pack(side="left", **pad)
        ttk.Checkbutton(mrow, text="Spread keys", variable=self.v_spread).pack(side="left", **pad)
        ttk.Button(mrow, text="Test connection", command=self.test_conn).pack(side="left", **pad)

        f = ttk.LabelFrame(r, text="PDF books (queue - processed top to bottom; drop PDFs or folders here)")
        f.pack(fill="both", **pad)
        self.queue_frame = f
        self.tree = ttk.Treeview(f, columns=QUEUE_COLS, show="tree headings", height=5)
        self.tree.heading("#0", text="File", anchor="w")
        heads = {"toc": "TOC pages", "tocsrc": "TOC from", "volmap": "Vol map", "pair": "Pair order"}
        for col, w in (("title", 200), ("author", 120), ("volume", 55), ("toc", 75), ("kind", 60),
                       ("tocsrc", 110), ("volmap", 90), ("pair", 70), ("category", 100)):
            self.tree.heading(col, text=heads.get(col, col.capitalize()), anchor="w")
            self.tree.column(col, width=w)
        self.tree.column("#0", width=210)
        self.tree.pack(side="left", fill="both", expand=True, **pad)
        qsb = ttk.Scrollbar(f, orient="vertical", command=self.tree.yview)
        self.tree.configure(yscrollcommand=qsb.set)
        qsb.pack(side="left", fill="y", pady=pad.get("pady", 0))
        b = ttk.Frame(f)
        b.pack(side="right", fill="y")
        ttk.Button(b, text="Add PDFs...", command=self.add_files).pack(fill="x", **pad)
        ud = ttk.Frame(b)
        ud.pack(fill="x")
        ttk.Button(ud, text="Up", width=6, command=lambda: self.move_selected(-1)).pack(side="left", expand=True, fill="x", **pad)
        ttk.Button(ud, text="Down", width=6, command=lambda: self.move_selected(1)).pack(side="left", expand=True, fill="x", **pad)
        ttk.Button(b, text="Edit metadata", command=self.edit_meta).pack(fill="x", **pad)
        ttk.Button(b, text="Remove", command=self.remove_files).pack(fill="x", **pad)

        f = ttk.LabelFrame(r, text="Output database & options")
        f.pack(fill="x", **pad)
        f.columnconfigure(1, weight=1)
        ttk.Label(f, text="SQLite file").grid(row=0, column=0, sticky="w", **pad)
        ttk.Entry(f, textvariable=self.v_db).grid(row=0, column=1, columnspan=7, sticky="ew", **pad)
        ttk.Button(f, text="Browse...", command=self.browse_db).grid(row=0, column=8, **pad)
        ttk.Button(f, text="Re-normalize DB", command=self.renormalize).grid(row=0, column=9, **pad)
        ttk.Button(f, text="Slim DB", command=self.slim).grid(row=0, column=10, **pad)
        ttk.Button(f, text="Relink PDFs", command=self.relink_pdfs).grid(row=0, column=11, **pad)
        ttk.Button(f, text="Manage books in DB...", command=self.manage_books).grid(
            row=1, column=9, columnspan=3, sticky="e", **pad)
        opts = (("DPI", self.v_dpi), ("Delay (s)", self.v_delay), ("Retries", self.v_retries),
                ("Thinking", self.v_think), ("Workers", self.v_workers), ("Image (png/jpeg)", self.v_imgfmt),
                ("Max out tokens", self.v_maxtok), ("From page", self.v_start), ("To page", self.v_end),
                ("Session cap (0=none)", self.v_cap))
        row = ttk.Frame(f)
        row.grid(row=1, column=0, columnspan=9, sticky="w")
        for i, (lbl, var) in enumerate(opts):
            r_, c_ = divmod(i, 6)                  # wrap to a second row so nothing is cut off
            ttk.Label(row, text=lbl).grid(row=r_, column=2 * c_, sticky="e", padx=(8, 2), pady=3)
            ttk.Entry(row, textvariable=var, width=7).grid(row=r_, column=2 * c_ + 1, pady=3)

        f = ttk.LabelFrame(r, text="Tesseract word boxes (search-hit highlighting; uses 'From/To page')")
        f.pack(fill="x", **pad)
        f.columnconfigure(1, weight=1)
        ttk.Label(f, text="tesseract.exe").grid(row=0, column=0, sticky="w", **pad)
        ttk.Entry(f, textvariable=self.v_tpath).grid(row=0, column=1, sticky="ew", **pad)
        ttk.Button(f, text="Browse...", command=self.browse_tess).grid(row=0, column=2, **pad)
        ttk.Label(f, text="(blank = PATH / Program Files)").grid(row=0, column=3, sticky="w", **pad)
        row = ttk.Frame(f)
        row.grid(row=1, column=0, columnspan=4, sticky="w")
        for i, (lbl, var, w) in enumerate((("Lang", self.v_tlang, 8), ("DPI", self.v_tdpi, 5),
                                            ("PSM", self.v_tpsm, 4), ("Workers", self.v_tworkers, 4),
                                            ("tessdata dir (optional)", self.v_tdata, 28))):
            ttk.Label(row, text=lbl).grid(row=0, column=2 * i, sticky="e", padx=(8, 2), pady=3)
            ttk.Entry(row, textvariable=var, width=w).grid(row=0, column=2 * i + 1, pady=3)
        row2 = ttk.Frame(f)
        row2.grid(row=2, column=0, columnspan=4, sticky="w")
        ttk.Checkbutton(row2, text="Redo pages that already have boxes", variable=self.v_tforce
                        ).pack(side="left", **pad)
        ttk.Checkbutton(row2, text="Run automatically after Start / Resume", variable=self.v_tafter
                        ).pack(side="left", **pad)
        self.btn_tess = ttk.Button(row2, text="Run Tesseract pass", command=self.start_tess)
        self.btn_tess.pack(side="left", **pad)

        f = ttk.LabelFrame(r, text="Embeddings (semantic-search vectors; covers every finished page in the database)")
        f.pack(fill="x", **pad)
        f.columnconfigure(1, weight=1)
        ttk.Label(f, text="API keys").grid(row=0, column=0, sticky="w", **pad)
        ttk.Entry(f, textvariable=self.v_ekeys, show="•").grid(row=0, column=1, sticky="ew", **pad)
        ttk.Label(f, text="comma-separated; spread over all keys, an unusable key is skipped (blank = the Gemini key above)"
                  ).grid(row=0, column=2, sticky="w", **pad)
        row = ttk.Frame(f)
        row.grid(row=1, column=0, columnspan=3, sticky="w")
        for i, (lbl, var, w) in enumerate((("Model", self.v_emodel, 20), ("Batch (max 100)", self.v_ebatch, 5),
                                            ("Pause (s)", self.v_esleep, 5), ("Max chars", self.v_emax, 6),
                                            ("Min chars", self.v_emin, 5), ("Workers", self.v_eworkers, 4))):
            ttk.Label(row, text=lbl).grid(row=0, column=2 * i, sticky="e", padx=(8, 2), pady=3)
            ttk.Entry(row, textvariable=var, width=w).grid(row=0, column=2 * i + 1, pady=3)
        row2 = ttk.Frame(f)
        row2.grid(row=2, column=0, columnspan=3, sticky="w")
        ttk.Checkbutton(row2, text="Run automatically after the OCR / Tesseract pass", variable=self.v_eafter
                        ).pack(side="left", **pad)
        self.btn_embed = ttk.Button(row2, text="Run embeddings", command=self.start_embed)
        self.btn_embed.pack(side="left", **pad)
        self.btn_rebuild = ttk.Button(row2, text="Rebuild all (API)", command=lambda: self.start_embed(rebuild=True))
        self.btn_rebuild.pack(side="left", **pad)

        f = ttk.LabelFrame(r, text="OCR prompt (editable)")
        self.prompt_frame = f                      # shown/hidden by the "Show prompt" checkbox (starts hidden)
        self.txt_prompt = scrolledtext.ScrolledText(f, height=6, wrap="word", **self._txt_style)
        self.txt_prompt.insert("1.0", self.prompt_text)
        self.txt_prompt.pack(fill="x", padx=6, pady=3)
        ttk.Button(f, text="Reset prompt", command=self.reset_prompt).pack(anchor="e", padx=6, pady=3)

        f = ttk.Frame(r)
        f.pack(fill="x", **pad)
        self.run_row = f
        self.btn_start = ttk.Button(f, text="Start / Resume", command=self.start)
        self.btn_start.pack(side="left", **pad)
        self.btn_sel = ttk.Button(f, text="Process selected only", command=lambda: self.start(True), state="disabled")
        self.btn_sel.pack(side="left", **pad)
        self.v_restart = tk.BooleanVar(value=False)
        self.chk_restart = ttk.Checkbutton(f, text="Start over (re-read from scratch)", variable=self.v_restart,
                                           state="disabled")
        self.chk_restart.pack(side="left", **pad)
        self.btn_split = ttk.Button(f, text="Retry refused pages (split)", command=self.start_split, state="disabled")
        self.btn_split.pack(side="left", **pad)
        self.tree.bind("<<TreeviewSelect>>", lambda e: self.update_sel_btn())
        self.btn_stop = ttk.Button(f, text="Stop", command=self.stop, state="disabled")
        self.btn_stop.pack(side="left", **pad)
        self.v_showprompt = tk.BooleanVar(value=False)
        ttk.Button(f, text="Pop out log", command=self.pop_log).pack(side="right", **pad)
        self.btn_status = ttk.Button(f, text="Full DB status", command=self.full_status)
        self.btn_status.pack(side="right", **pad)
        ttk.Checkbutton(f, text="Show prompt", variable=self.v_showprompt,
                        command=self.toggle_prompt).pack(side="right", **pad)
        self.bar = ttk.Progressbar(f, mode="determinate")
        self.bar.pack(side="left", fill="x", expand=True, **pad)
        self.lbl = ttk.Label(f, text="Idle", width=30, anchor="w")
        self.lbl.pack(side="left", **pad)

        f = ttk.LabelFrame(r, text="Log")
        f.pack(fill="both", expand=True, **pad)
        self.log_win = self.log_big = None
        self.log_box = scrolledtext.ScrolledText(f, height=14, state="disabled", wrap="word", **self._txt_style)
        self.log_box.pack(fill="both", expand=True, padx=6, pady=3)
        self.log_box.tag_config("INFO", foreground="#0b5d5e")
        self.log_box.tag_config("MARK", foreground="#1a56db")
        self.log_box.tag_config("WARN", foreground="#c2570c")
        self.log_box.tag_config("ERROR", foreground="#b3261e", background="#ffe9d6")
        self.summ_tabs(self.log_box)

    def summ_tabs(self, box):
        """Purple SUMM tag with pixel tab stops: the Book field is right-aligned (ends at the first stop), the
        other columns start at fixed stops - independent of the glyph widths of Arabic titles."""
        cw = tkfont.Font(font=box.cget("font")).measure("0")
        x1 = (17 + 36 + 1) * cw                  # 17 = length of the "[hh:mm:ss] SUMM  " prefix, 36 = title width
        x2 = x1 + 2 * cw
        step = 14 * cw
        box.tag_config("SUMM", foreground="#7b1fa2",
                       tabs=(x1, "right", x2, "left", x2 + step, "left", x2 + 2 * step, "left", x2 + 3 * step, "left"))

    def toggle_prompt(self):
        if self.v_showprompt.get():
            self.prompt_frame.pack(fill="x", before=self.run_row, padx=6, pady=3)
        else:
            self.prompt_frame.pack_forget()

    def pop_log(self):
        """Separate, freely resizable window that mirrors the log (history + live)."""
        if self.log_win is not None and self.log_win.winfo_exists():
            self.log_win.lift()
            return
        w = self.log_win = tk.Toplevel(self.root)
        w.title("OCR log")
        w.geometry("1100x700")
        box = self.log_big = scrolledtext.ScrolledText(w, state="normal", wrap="word", **self._txt_style)
        box.pack(fill="both", expand=True)
        for tag, kw in (("INFO", {"foreground": "#0b5d5e"}), ("MARK", {"foreground": "#1a56db"}),
                        ("WARN", {"foreground": "#c2570c"}),
                        ("ERROR", {"foreground": "#b3261e", "background": "#ffe9d6"})):
            box.tag_config(tag, **kw)
        self.summ_tabs(box)
        for line in self.log_box.get("1.0", "end-1c").split("\n"):
            m = re.match(r"\[[\d:]+\] (INFO|WARN|ERROR|SUMM)\s+(.*)", line)
            tag = "MARK" if m and m.group(1) == "INFO" and _MARK_RE.match(m.group(2)) else (m.group(1) if m else "INFO")
            box.insert("end", line + "\n", tag)
        box.see("end")
        box.config(state="disabled")

        def closed():
            self.log_big = self.log_win = None
            w.destroy()
        w.protocol("WM_DELETE_WINDOW", closed)

    # -- drag & drop ---------------------------------------------------------
    def setup_dnd(self):
        if self.dnd == "tkdnd":
            for w in (self.root, self.queue_frame, self.tree):
                try:
                    w.drop_target_register(DND_FILES)
                    w.dnd_bind("<<Drop>>", self.on_drop)
                except Exception as e:
                    self.dnd = None
                    self.ui_log("WARN", f"Drag & drop (tkinterdnd2) could not be enabled: {e}")
                    break
        elif self.dnd == "windnd":
            try:
                windnd.hook_dropfiles(self.root, func=self.on_drop_win, force_unicode=True)
            except Exception as e:
                self.dnd = None
                self.ui_log("WARN", f"Drag & drop (windnd) could not be enabled: {e}")
        if self.dnd is None:
            self.ui_log("INFO", "Drag & drop is off (optional: pip install tkinterdnd2, or windnd on Windows).")

    def on_drop(self, event):                           # tkinterdnd2: event.data is a Tcl list of paths
        self.add_paths(self.root.tk.splitlist(event.data))
        return event.action

    def on_drop_win(self, files):                       # windnd: list of str (or bytes)
        enc = sys.getfilesystemencoding() or "utf-8"
        self.add_paths([f.decode(enc, "replace") if isinstance(f, bytes) else f for f in files])

    # -- helpers -------------------------------------------------------------
    def model_choices(self):
        """Endpoints of the enabled models, in config order (a saved model that is not listed is kept at the end)."""
        vals = [m["endpoint"] for m in self.models if model_enabled(m)]
        cur = self.v_model.get().strip()
        if cur and cur not in vals:
            vals.append(cur)
        return vals

    def on_model_pick(self, _e=None):
        """Picking a model fills the Thinking field with the lowest level that model accepts."""
        for m in self.models:
            if m["endpoint"] == self.v_model.get().strip():
                self.v_think.set(m["thinking"])
                break

    def load_cfg(self):
        try:
            with open(CFG_PATH, encoding="utf-8") as f:
                return json.load(f)
        except (OSError, ValueError):
            return {}

    def save_cfg(self, cfg):
        old = self.load_cfg()
        data = {k: cfg[k] for k in ("base_url", "model", "db_path", "dpi", "delay", "retries",
                                    "max_tokens", "cap", "prompt", "think", "workers", "img_fmt") if k in cfg}
        for k in ("base_url", "model", "dpi", "delay", "retries", "max_tokens", "cap", "prompt", "think", "workers", "img_fmt"):
            if k not in data and k in old:
                data[k] = old[k]           # a Tesseract-only run must not wipe the Gemini settings
        for k in ("tess_path", "tess_data", "tess_lang", "tess_dpi", "tess_psm", "tess_workers"):
            if k in cfg:
                data[k] = cfg[k]
            elif k in old:
                data[k] = old[k]
        data["rotate"] = bool(self.v_rotate.get())
        data["spread_keys"] = bool(self.v_spread.get())
        data["models"] = old.get("models") or [dict(m) for m in DEFAULT_MODELS]    # the model list is never overwritten
        data["tess_after"] = bool(self.v_tafter.get())
        self.put_embed_fields(data)
        data["start"], data["end"] = self.v_start.get(), self.v_end.get()
        data["prompt_rev"] = PROMPT_REV
        data["files"] = self.queued_files()          # remembered between sessions
        if "api_key" in cfg:
            data["api_key"] = cfg["api_key"] if self.v_remember.get() else ""
        else:
            data["api_key"] = old.get("api_key", "") if self.v_remember.get() else ""
        try:
            with open(CFG_PATH, "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False, indent=2)
        except OSError:
            pass

    def put_embed_fields(self, data):
        """Writes the Embeddings settings (read straight from the window) into a config dict."""
        for k, var in (("embed_model", self.v_emodel), ("embed_batch", self.v_ebatch), ("embed_sleep", self.v_esleep),
                       ("embed_max_chars", self.v_emax), ("embed_min_chars", self.v_emin),
                       ("embed_workers", self.v_eworkers)):
            data[k] = var.get()
        data["embed_after"] = bool(self.v_eafter.get())
        data["embed_keys"] = self.v_ekeys.get() if self.v_remember.get() else ""

    def save_embed_cfg(self):
        data = self.load_cfg()
        self.put_embed_fields(data)
        try:
            with open(CFG_PATH, "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False, indent=2)
        except OSError:
            pass

    def save_files(self):
        """Remember the queued PDFs (path + title/author/volume/TOC/...) without touching other settings."""
        data = self.load_cfg()
        data["files"] = self.queued_files()
        try:
            with open(CFG_PATH, "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False, indent=2)
        except OSError:
            pass

    def has_path(self, p):
        key = os.path.normcase(os.path.normpath(p))
        return any(os.path.normcase(os.path.normpath(i)) == key for i in self.tree.get_children())

    def insert_pdf(self, p, title=None, author="", volume="", toc="", kind="book", tocsrc="", volmap="", pair="auto",
                   category=""):
        """Adds one PDF to the queue unless it is already there. -> True if added."""
        if self.has_path(p):
            return False
        self.tree.insert("", "end", iid=p, text=os.path.basename(p),
                         values=(title if title is not None else os.path.splitext(os.path.basename(p))[0],
                                 author, volume, toc, norm_kind(kind), tocsrc, volmap, norm_pair(pair), category))
        return True

    def restore_files(self, saved):
        missing = 0
        for it in saved or []:
            p = it.get("path") if isinstance(it, dict) else None
            if not p:
                continue
            if not os.path.isfile(p):
                missing += 1
                continue
            self.insert_pdf(os.path.normpath(p), it.get("title", ""), it.get("author", ""), it.get("volume", ""),
                            it.get("toc", ""), it.get("kind"), os.path.basename(str(it.get("toc_src") or "")),
                            it.get("volmap", ""), it.get("pair"), it.get("category", ""))
        if missing:
            self.ui_log("WARN", f"{missing} remembered PDF(s) no longer exist and were dropped from the list.")

    def on_close(self):
        self.save_files()
        self.root.destroy()

    def get_tess_cfg(self):
        try:
            def opt_int(v):
                v = v.get().strip()
                return int(v) if v else None
            cfg = {
                "db_path": self.v_db.get().strip(),
                "start": opt_int(self.v_start),
                "end": opt_int(self.v_end),
                "tess_path": self.v_tpath.get().strip(),
                "tess_data": self.v_tdata.get().strip(),
                "tess_lang": self.v_tlang.get().strip() or "ara",
                "tess_dpi": int(self.v_tdpi.get()),
                "tess_psm": int(self.v_tpsm.get()),
                "tess_workers": int(self.v_tworkers.get()),
                "tess_force": bool(self.v_tforce.get()),
            }
        except ValueError:
            messagebox.showerror("Invalid input", "Check the Tesseract numeric fields (DPI, PSM, workers, pages).")
            return None
        if not cfg["db_path"]:
            messagebox.showerror("Missing input", "SQLite file is required.")
            return None
        if not 72 <= cfg["tess_dpi"] <= 400:
            messagebox.showerror("Invalid input", "Tesseract DPI must be between 72 and 400 (200 recommended).")
            return None
        return cfg

    def get_embed_cfg(self, rebuild=False):
        try:
            cfg = {
                "db_path": self.v_db.get().strip(),
                "base_url": self.v_url.get().strip() or DEFAULT_URL,
                "embed_model": self.v_emodel.get().strip().replace("models/", ""),
                "embed_batch": min(max(int(self.v_ebatch.get()), 1), 100),
                "embed_sleep": max(float(self.v_esleep.get()), 0.0),
                "embed_max_chars": max(int(self.v_emax.get()), 200),
                "embed_min_chars": max(int(self.v_emin.get()), 0),
                "embed_workers": max(int(self.v_eworkers.get() or 1), 1),
                "embed_rebuild": bool(rebuild),
            }
        except ValueError:
            messagebox.showerror("Invalid input", "Check the Embeddings numeric fields (batch, pause, chars).")
            return None
        cfg["embed_keys"] = split_keys(self.v_ekeys.get()) or split_keys(self.v_key.get())
        for k, label in (("db_path", "SQLite file"), ("embed_model", "Embedding model"), ("embed_keys", "API key")):
            if not cfg[k]:
                messagebox.showerror("Missing input", f"{label} is required.")
                return None
        return cfg

    def get_cfg(self):
        try:
            def opt_int(v):
                v = v.get().strip()
                return int(v) if v else None
            cfg = {
                "api_key": self.v_key.get().strip(),
                "base_url": self.v_url.get().strip(),
                "model": self.v_model.get().strip().replace("models/", ""),
                "db_path": self.v_db.get().strip(),
                "dpi": int(self.v_dpi.get()),
                "delay": float(self.v_delay.get()),
                "retries": int(self.v_retries.get()),
                "think": self.v_think.get().strip().lower(),
                "rotate": bool(self.v_rotate.get()),
                "img_fmt": self.v_imgfmt.get().strip().lower() or "png",
                "workers": max(1, int(self.v_workers.get() or 1)),
                "max_tokens": int(self.v_maxtok.get()),
                "start": opt_int(self.v_start),
                "end": opt_int(self.v_end),
                "cap": int(self.v_cap.get() or 0),
                "prompt": self.txt_prompt.get("1.0", "end").strip(),
            }
        except ValueError:
            messagebox.showerror("Invalid input", "Check the numeric fields (DPI, delay, retries, pages...).")
            return None
        for k, label in (("api_key", "API key"), ("base_url", "Base URL"), ("model", "Model"),
                         ("db_path", "SQLite file"), ("prompt", "Prompt")):
            if not cfg[k]:
                messagebox.showerror("Missing input", f"{label} is required.")
                return None
        pool = []                      # the API key first, then the Embeddings pool (same rotation as embeddings)
        for k in split_keys(cfg["api_key"]) + split_keys(self.v_ekeys.get()):
            if k not in pool:
                pool.append(k)
        cfg["ks"] = _SharedKeys(pool, spread=bool(self.v_spread.get()))
        if len(pool) > 1:
            self.ui_log("INFO", f"API keys: {len(pool)}, " + ("requests spread over all keys"
                        if self.v_spread.get() else "one key at a time (the next one when it fails)"))
        cfg["rotator"] = None
        if cfg["rotate"]:
            listed = [m for m in self.models if model_enabled(m)]
            if len(listed) >= 2:
                cfg["rotator"] = ModelRotator(listed, cfg["model"])
            else:
                self.ui_log("WARN", "Rotate needs at least 2 enabled models - using the selected model only.")
        return cfg

    def ui_log(self, level, msg):
        self.log_box.config(state="normal")
        tag = "MARK" if level == "INFO" and _MARK_RE.match(msg) else level
        self.log_box.insert("end", f"[{datetime.now():%H:%M:%S}] {level:<5} {msg}\n", tag)
        self.log_box.see("end")
        self.log_box.config(state="disabled")
        if self.log_big is not None:
            try:
                self.log_big.config(state="normal")
                self.log_big.insert("end", f"[{datetime.now():%H:%M:%S}] {level:<5} {msg}\n", tag)
                self.log_big.see("end")
                self.log_big.config(state="disabled")
            except tk.TclError:
                self.log_big = None

    def row_values(self, iid):
        v = [str(x) for x in self.tree.item(iid, "values")]
        return v + [""] * (len(QUEUE_COLS) - len(v))

    def resolve_src(self, name, self_iid):
        """'TOC from' shows only a file name; this finds the queued item (an Index one first) it refers to."""
        if not name:
            return ""
        base = os.path.basename(name).lower()
        cands = [i for i in self.tree.get_children()
                 if i != self_iid and os.path.basename(i).lower() == base]
        cands.sort(key=lambda i: norm_kind(self.row_values(i)[4]) != "index")
        return cands[0] if cands else ""

    def queued_files(self):
        """Queue in display order (this is the processing order)."""
        out = []
        for iid in self.tree.get_children():
            v = self.row_values(iid)
            out.append({"path": iid, "title": v[0] or os.path.basename(iid), "author": v[1], "volume": v[2],
                        "toc": v[3], "kind": norm_kind(v[4]),
                        "toc_src": self.resolve_src(v[5], iid) or v[5],    # path of the index volume (or the typed name)
                        "volmap": v[6], "pair": norm_pair(v[7]), "category": v[8]})
        return out

    def update_sel_btn(self):
        """'Process selected only' is available while idle and at least one queue row is highlighted."""
        on = bool(self.tree.selection()) and not getattr(self, "_busy", False)
        self.btn_sel.config(state="normal" if on else "disabled")
        self.btn_split.config(state="normal" if on else "disabled")
        self.chk_restart.config(state="normal" if on else "disabled")
        if not on and not getattr(self, "_busy", False):
            self.v_restart.set(False)

    def set_busy(self, busy):
        self._busy = busy
        self.update_sel_btn()
        self.btn_start.config(state="disabled" if busy else "normal")
        self.btn_tess.config(state="disabled" if busy else "normal")
        self.btn_embed.config(state="disabled" if busy else "normal")
        self.btn_rebuild.config(state="disabled" if busy else "normal")
        self.btn_stop.config(state="normal" if busy else "disabled")
        self.update_status_btn()

    def update_status_btn(self):
        """Full DB status stays off while a job runs (its counts would be mid-run) or while it is itself reading."""
        if getattr(self, "btn_status", None) is None:
            return
        off = getattr(self, "_busy", False) or getattr(self, "_status_reading", False)
        self.btn_status.config(state="disabled" if off else "normal")

    # -- actions -------------------------------------------------------------
    def add_paths(self, paths):
        """PDFs and folders (one level) from drag & drop or the file dialog; natural order (vol 2 before vol 10)."""
        found = []
        for p in paths:
            p = os.path.normpath(str(p))
            if os.path.isdir(p):
                try:
                    found += [os.path.join(p, f) for f in os.listdir(p) if f.lower().endswith(".pdf")]
                except OSError:
                    pass
            elif p.lower().endswith(".pdf") and os.path.isfile(p):
                found.append(p)
        added = 0
        for p in sorted(found, key=natural_key):
            if self.insert_pdf(p):
                added += 1
        if added:
            self.save_files()
            self.ui_log("INFO", f"Added {added} PDF(s) to the queue.")
        elif paths:
            self.ui_log("WARN", "Nothing added (no new PDF files in the dropped/selected items).")

    def add_files(self):
        self.add_paths(filedialog.askopenfilenames(filetypes=[("PDF", "*.pdf")]))

    def move_selected(self, d):
        """Move the selected queue rows one step up (d=-1) or down (d=+1)."""
        kids = list(self.tree.get_children())
        sel = set(self.tree.selection())
        idx = sorted(kids.index(s) for s in sel if s in kids)
        if not idx:
            return
        if (d < 0 and idx[0] == 0) or (d > 0 and idx[-1] == len(kids) - 1):
            return
        for i in (idx if d < 0 else reversed(idx)):
            self.tree.move(kids[i], "", i + d)
        self.save_files()

    def edit_meta(self):
        for iid in self.tree.selection():
            t, a, v, tc, kind, src, vmap, pair, cat = self.row_values(iid)[:9]
            kind = norm_kind(kind)
            got = self.ask_title_author(t, a, cat)
            if got is None:
                continue
            t, a, cat = got
            v = simpledialog.askstring("Volume", "Volume number (optional; needed when this volume takes its "
                                       "TOC from a shared index volume):", initialvalue=v, parent=self.root) or ""
            kind = self.ask_kind(kind)
            if kind == "index":
                tc = simpledialog.askstring("Index pages", "Pages of this PDF that hold the index / TOC entries, "
                                            "e.g. 5-300 (blank = the whole PDF):",
                                            initialvalue=tc, parent=self.root) or ""
                vmap = simpledialog.askstring(
                    "Volume map", "Optional. Only for entries whose volume is not printed in the index: printed-page "
                    "ranges per volume, e.g. 1-320:1, 321-650:2 (blank = none):",
                    initialvalue=vmap, parent=self.root) or ""
                pair = self.ask_pair(pair)
                src = ""
            else:
                tc = simpledialog.askstring("TOC pages", "Table-of-contents pages inside THIS PDF, e.g. 6-12 "
                                            "(blank = none):", initialvalue=tc, parent=self.root) or ""
                src = self.ask_toc_source(src, iid)
                vmap, pair = "", "auto"
            self.tree.item(iid, values=(t, a, v, tc, kind, src, vmap, norm_pair(pair), cat))
        self.save_files()

    def ask_title_author(self, title, author, category):
        """One wide modal for title, author and category (the old one-line prompts cut long entries off).
        -> (title, author, category), or None on Cancel."""
        dlg = tk.Toplevel(self.root)
        dlg.title("Book details")
        dlg.transient(self.root)
        dlg.resizable(True, False)
        dlg.columnconfigure(1, weight=1)
        vt, va, vc = tk.StringVar(value=title), tk.StringVar(value=author), tk.StringVar(value=category)
        used = sorted({self.row_values(i)[8] for i in self.tree.get_children()} - {""})
        cats = list(dict.fromkeys(list(CATEGORIES) + used))
        ents = []
        for r_, (lab, var) in enumerate((("Title:", vt), ("Author:", va), ("Category:", vc))):
            ttk.Label(dlg, text=lab).grid(row=r_, column=0, sticky="w", padx=(12, 6), pady=6)
            if var is vc:
                e = ttk.Combobox(dlg, textvariable=var, values=cats, width=110)
            else:
                e = make_text_entry(dlg, textvariable=var, width=110)     # Arabic-safe: titles/authors are mostly Arabic
                e.bind("<Return>", lambda ev: ok())
            e.grid(row=r_, column=1, sticky="ew", padx=(0, 12), pady=6)
            ents.append(e)
        out = {"v": None}

        def ok():
            out["v"] = (vt.get().strip(), va.get().strip(), vc.get().strip())
            dlg.destroy()
        row = ttk.Frame(dlg)
        row.grid(row=3, column=0, columnspan=2, sticky="e", padx=12, pady=(4, 12))
        ttk.Button(row, text="OK", command=ok).pack(side="right")
        ttk.Button(row, text="Cancel", command=dlg.destroy).pack(side="right", padx=6)
        dlg.bind("<Return>", lambda e: ok())
        dlg.bind("<Escape>", lambda e: dlg.destroy())
        ents[0].focus_set()
        dlg.grab_set()
        dlg.wait_window()
        return out["v"]

    def ask_kind(self, current):
        """Small modal Book/Article/Index chooser (Cancel keeps the current value)."""
        dlg = tk.Toplevel(self.root)
        dlg.title("Kind")
        dlg.transient(self.root)
        dlg.resizable(False, False)
        var = tk.StringVar(value=norm_kind(current))
        ttk.Label(dlg, text="This PDF is a:").pack(anchor="w", padx=14, pady=(12, 4))
        ttk.Radiobutton(dlg, text="Book", variable=var, value="book").pack(anchor="w", padx=24)
        ttk.Radiobutton(dlg, text="Article", variable=var, value="article").pack(anchor="w", padx=24)
        ttk.Radiobutton(dlg, text="Index / TOC volume (shared by other volumes)", variable=var, value="index"
                        ).pack(anchor="w", padx=24)
        out = {"v": norm_kind(current)}

        def ok():
            out["v"] = var.get()
            dlg.destroy()
        row = ttk.Frame(dlg)
        row.pack(fill="x", padx=14, pady=12)
        ttk.Button(row, text="OK", command=ok).pack(side="right")
        ttk.Button(row, text="Cancel", command=dlg.destroy).pack(side="right", padx=6)
        dlg.protocol("WM_DELETE_WINDOW", dlg.destroy)
        dlg.bind("<Return>", lambda e: ok())
        dlg.bind("<Escape>", lambda e: dlg.destroy())
        dlg.grab_set()
        dlg.wait_window()
        return out["v"]

    def ask_pair(self, current):
        """Modal chooser for how 'a/b' pairs are read in an index (Cancel keeps the current value)."""
        dlg = tk.Toplevel(self.root)
        dlg.title("Pair order")
        dlg.transient(self.root)
        dlg.resizable(False, False)
        var = tk.StringVar(value=norm_pair(current))
        ttk.Label(dlg, text="In this index, entries show a pair like 290/1. Which number is the volume?"
                  ).pack(anchor="w", padx=14, pady=(12, 4))
        for val, txt in (("auto", "Auto (decide from the index itself)"),
                         ("vol", "Volume is the number on the RIGHT (read first)"),
                         ("page", "Volume is the number on the LEFT")):
            ttk.Radiobutton(dlg, text=txt, variable=var, value=val).pack(anchor="w", padx=24)
        out = {"v": norm_pair(current)}

        def ok():
            out["v"] = var.get()
            dlg.destroy()
        row = ttk.Frame(dlg)
        row.pack(fill="x", padx=14, pady=12)
        ttk.Button(row, text="OK", command=ok).pack(side="right")
        ttk.Button(row, text="Cancel", command=dlg.destroy).pack(side="right", padx=6)
        dlg.protocol("WM_DELETE_WINDOW", dlg.destroy)
        dlg.bind("<Return>", lambda e: ok())
        dlg.bind("<Escape>", lambda e: dlg.destroy())
        dlg.grab_set()
        dlg.wait_window()
        return out["v"]

    def ask_toc_source(self, current, self_iid):
        """Modal chooser: which queued Index volume this book takes its TOC from. -> file name ('' = none).
        Returns the current value untouched when no Index volume is queued (or on Cancel)."""
        cands = [i for i in self.tree.get_children()
                 if i != self_iid and norm_kind(self.row_values(i)[4]) == "index"]
        if not cands:
            return current
        labels = ["(none)"] + [f"{self.row_values(i)[0] or os.path.basename(i)}  -  {os.path.basename(i)}"
                               for i in cands]
        names = [""] + [os.path.basename(i) for i in cands]
        dlg = tk.Toplevel(self.root)
        dlg.title("TOC from")
        dlg.transient(self.root)
        dlg.resizable(False, False)
        ttk.Label(dlg, text="Take this volume's table of contents from the index volume:"
                  ).pack(anchor="w", padx=14, pady=(12, 4))
        cb = ttk.Combobox(dlg, values=labels, state="readonly", width=64)
        cb.current(names.index(current) if current in names else 0)
        cb.pack(padx=14, pady=4)
        out = {"v": current}

        def ok():
            out["v"] = names[cb.current()]
            dlg.destroy()
        row = ttk.Frame(dlg)
        row.pack(fill="x", padx=14, pady=12)
        ttk.Button(row, text="OK", command=ok).pack(side="right")
        ttk.Button(row, text="Cancel", command=dlg.destroy).pack(side="right", padx=6)
        dlg.protocol("WM_DELETE_WINDOW", dlg.destroy)
        dlg.bind("<Return>", lambda e: ok())
        dlg.bind("<Escape>", lambda e: dlg.destroy())
        dlg.grab_set()
        dlg.wait_window()
        return out["v"]

    def remove_files(self):
        for iid in self.tree.selection():
            self.tree.delete(iid)
        self.save_files()

    def browse_db(self):
        p = filedialog.asksaveasfilename(defaultextension=".db", confirmoverwrite=False,
                                         filetypes=[("SQLite", "*.db *.sqlite"), ("All", "*.*")])
        if p:
            self.v_db.set(p)

    def manage_books(self):
        """Pop-up listing every book stored in the database, to delete the ones you pick (with everything linked)."""
        path = self.v_db.get().strip()
        if not os.path.isfile(path):
            messagebox.showerror("Database", "SQLite file not found.")
            return
        if self.worker is not None and self.worker.is_alive():
            messagebox.showerror("Busy", "Stop the running job first.")
            return
        if getattr(self, "books_win", None) is not None and self.books_win.winfo_exists():
            self.books_win.lift()
            return
        w = self.books_win = tk.Toplevel(self.root)
        w.title("Books in the database")
        w.geometry("900x520")
        cols = ("id", "title", "author", "volume", "kind", "pages")
        tv = ttk.Treeview(w, columns=cols, show="headings", selectmode="extended")
        for c_, text, wd in (("id", "ID", 50), ("title", "Title", 320), ("author", "Author", 200),
                             ("volume", "Volume", 70), ("kind", "Kind", 70), ("pages", "Pages", 70)):
            tv.heading(c_, text=text)
            tv.column(c_, width=wd, anchor="w")
        sb = ttk.Scrollbar(w, orient="vertical", command=tv.yview)
        tv.configure(yscrollcommand=sb.set)
        bar = ttk.Frame(w)
        bar.pack(side="bottom", fill="x")
        sb.pack(side="right", fill="y")
        tv.pack(side="left", fill="both", expand=True)
        info = ttk.Label(bar, text="")
        info.pack(side="left", padx=8, pady=6)

        def refresh():
            tv.delete(*tv.get_children())
            try:
                rows = list_db_books(path)
            except Exception as e:
                messagebox.showerror("Database", str(e), parent=w)
                return
            for r_ in rows:
                tv.insert("", "end", iid=str(r_[0]), values=tuple("" if v is None else v for v in r_))
            info.config(text=f"{len(rows)} book(s)")

        def delete_sel():
            sel = [int(i) for i in tv.selection()]
            if not sel:
                messagebox.showinfo("Delete", "Select at least one book.", parent=w)
                return
            if self.worker is not None and self.worker.is_alive():
                messagebox.showerror("Busy", "Stop the running job first.", parent=w)
                return
            names = "\n".join("- " + str(tv.set(str(i), "title")) for i in sel)
            if not messagebox.askyesno("Delete from database",
                                       "These books will be DELETED with everything stored for them (text, headings, "
                                       "contents matches, word boxes, embeddings). This cannot be undone. Make sure "
                                       "you have a backup copy of the database.\n\n" + names + "\n\nContinue?",
                                       icon="warning", parent=w):
                return
            try:
                n = delete_books_from_db(path, sel)
                self.q.put(("log", "INFO", f"Deleted {n} book(s) from {path}"))
            except Exception as e:
                messagebox.showerror("Delete failed", str(e), parent=w)
            refresh()

        ttk.Button(bar, text="Close", command=w.destroy).pack(side="right", padx=8, pady=6)
        ttk.Button(bar, text="Delete selected", command=delete_sel).pack(side="right", padx=8, pady=6)
        ttk.Button(bar, text="Refresh", command=refresh).pack(side="right", padx=8, pady=6)
        refresh()

    def browse_tess(self):
        p = filedialog.askopenfilename(filetypes=[("tesseract", "tesseract.exe tesseract"), ("All", "*.*")])
        if p:
            self.v_tpath.set(p)

    def renormalize(self):
        path = self.v_db.get().strip()
        if not os.path.isfile(path):
            messagebox.showerror("Database", "SQLite file not found.")
            return
        if self.worker is not None and self.worker.is_alive():
            messagebox.showerror("Busy", "Stop the running job first.")
            return
        if not messagebox.askyesno("Re-normalize", "Recompute the search text from the stored raw OCR for every "
                                   "page? No API calls are made."):
            return

        def job():
            try:
                n = renormalize_db(path)
                self.q.put(("log", "INFO", f"Re-normalized {n} pages in {path}"))
            except Exception as e:
                self.q.put(("log", "ERROR", f"Re-normalize failed: {e}"))
        threading.Thread(target=job, daemon=True).start()

    def slim(self):
        path = self.v_db.get().strip()
        if not os.path.isfile(path):
            messagebox.showerror("Database", "SQLite file not found.")
            return
        if self.worker is not None and self.worker.is_alive():
            messagebox.showerror("Busy", "Stop the running job first.")
            return
        if not messagebox.askyesno("Slim DB", "One-time shrink: converts the word boxes, removes the duplicate float "
                                   "copy of the vectors, rebuilds the vector tables with small chunks, clears "
                                   "raw_response and runs VACUUM. No API calls.\n\nMake a backup copy of the "
                                   "database first. Continue?"):
            return

        def job():
            try:
                slim_database(path, lambda m: self.q.put(("log", "INFO", m)))
            except Exception as e:
                self.q.put(("log", "ERROR", f"Slim failed: {e}"))
        threading.Thread(target=job, daemon=True).start()

    def relink_pdfs(self):
        """Re-point books.file_path for PDFs that moved. Only that column changes; a new path is
        accepted only if the file's SHA-256 equals the stored file_hash."""
        path = self.v_db.get().strip()
        if not os.path.isfile(path):
            messagebox.showerror("Database", "SQLite file not found.")
            return
        if self.worker is not None and self.worker.is_alive():
            messagebox.showerror("Busy", "Stop the running job first.")
            return
        db = sqlite3.connect(path)
        try:
            rows = db.execute("SELECT id,title,file_name,file_path,file_hash FROM books").fetchall()
            missing = [r for r in rows if not (r[3] and os.path.isfile(r[3]))]
            if not missing:
                messagebox.showinfo("Relink PDFs", f"All {len(rows)} stored PDF paths exist. Nothing to do.")
                return
            folder = filedialog.askdirectory(
                title=f"{len(missing)} PDF(s) not found. Pick the folder that now holds them (subfolders are searched)")
            if not folder:
                return
            wanted = {r[4]: r for r in missing}
            by_name = {}
            for root, _dirs, fnames in os.walk(folder):
                for fn in fnames:
                    if fn.lower().endswith(".pdf"):
                        by_name.setdefault(fn.lower(), []).append(os.path.join(root, fn))
            found = {}                                     # book id -> new path
            self.root.config(cursor="watch")
            self.root.update_idletasks()
            names = {r[0]: (r[2] or "").lower() for r in missing}
            for bid, nm in names.items():                  # 1st pass: same file name, hash must match
                for cand in by_name.get(nm, []):
                    if sha256_file(cand) == next(r[4] for r in missing if r[0] == bid):
                        found[bid] = cand
                        break
            rest = [r for r in missing if r[0] not in found]
            if rest:                                       # 2nd pass: renamed files, hash every PDF once
                hashes = {r[4]: r[0] for r in rest}
                for lst in by_name.values():
                    for cand in lst:
                        bid = hashes.get(sha256_file(cand))
                        if bid and bid not in found:
                            found[bid] = cand
            self.root.config(cursor="")
            if not found:
                messagebox.showwarning("Relink PDFs", "No PDF in that folder matches a missing book's hash.")
                return
            lines = [f"{r[1] or r[2]}\n   -> {found[r[0]]}" for r in missing if r[0] in found]
            left = len(missing) - len(found)
            msg = (f"Update the stored path of {len(found)} book(s)?\n\n" + "\n".join(lines[:15])
                   + (f"\n... and {len(lines) - 15} more" if len(lines) > 15 else "")
                   + (f"\n\n{left} book(s) still not found." if left else "")
                   + "\n\nOnly the file path changes; no text or vectors are touched.")
            if not messagebox.askyesno("Relink PDFs", msg):
                return
            for bid, newp in found.items():
                db.execute("UPDATE books SET file_path=?, file_name=? WHERE id=?",
                           (newp, os.path.basename(newp), bid))
            db.commit()
            self.q.put(("log", "INFO", f"Relinked {len(found)} PDF path(s); {left} still missing."))
        finally:
            self.root.config(cursor="")
            db.close()

    def reset_prompt(self):
        self.txt_prompt.delete("1.0", "end")
        self.txt_prompt.insert("1.0", DEFAULT_PROMPT)

    def test_conn(self):
        key, base = self.v_key.get().strip(), self.v_url.get().strip().rstrip("/")
        model = self.v_model.get().strip().replace("models/", "")
        if not (key and base and model):
            messagebox.showerror("Missing input", "API key, Base URL and Model are required.")
            return

        def job():
            try:
                r = requests.post(f"{base}/models/{model}:generateContent",
                                  headers={"x-goog-api-key": key, "Content-Type": "application/json"},
                                  json={"contents": [{"parts": [{"text": "Reply with OK"}]}]}, timeout=30)
                ok = r.status_code == 200
                self.q.put(("log", "INFO" if ok else "ERROR",
                            f"Test: HTTP {r.status_code} " + ("- connection OK" if ok else r.text[:250])))
            except requests.RequestException as e:
                self.q.put(("log", "ERROR", f"Test failed: {e}"))
        threading.Thread(target=job, daemon=True).start()

    def start(self, selected_only=False):
        """Start / Resume runs the whole queue; 'Process selected only' runs just the highlighted rows."""
        cfg = self.get_cfg()
        if not cfg:
            return
        files = self.queued_files()
        paths = {f_["path"] for f_ in files}
        if selected_only:
            sel = set(self.tree.selection())
            files = [f_ for f_ in files if f_["path"] in sel]
        if not files:
            messagebox.showerror("No files", "Select at least one queued PDF." if selected_only else "Add at least one PDF.")
            return
        restart = selected_only and self.v_restart.get()
        if restart:
            names = "\n".join("- " + f_["title"] for f_ in files)
            if not messagebox.askyesno("Start over",
                                       "Everything stored for these books (text, headings, contents matches, "
                                       "word boxes and search data) will be ERASED and re-read from scratch "
                                       "with AI calls:\n\n" + names + "\n\nContinue?", icon="warning"):
                return
            for f_ in files:
                f_["restart"] = True
        self.v_restart.set(False)
        for f_ in files:
            try:
                parse_range(f_["toc"])
            except ValueError:
                messagebox.showerror("TOC pages", f"Invalid TOC page range for {f_['title']}: use e.g. 6-12")
                return
            try:
                parse_volmap(f_["volmap"])
            except ValueError as e:
                messagebox.showerror("Vol map", f"{f_['title']}: {e}")
                return
            if f_["kind"] != "index" and f_["toc_src"] and f_["toc_src"] not in paths:
                messagebox.showerror("TOC from", f"{f_['title']}: the index volume '{os.path.basename(f_['toc_src'])}'"
                                     " is not in the queue. Add it (Kind = Index) or clear 'TOC from'.")
                return
        tcfg = None
        if self.v_tafter.get():
            tcfg = self.get_tess_cfg()
            if not tcfg:
                return
            cfg.update({k: v for k, v in tcfg.items() if k.startswith("tess_")})
        ecfg = None
        if self.v_eafter.get():
            ecfg = self.get_embed_cfg()
            if not ecfg:
                return
        self.save_cfg(cfg)
        self.chain_files = (files, tcfg) if tcfg else None
        self.chain_embed = ecfg
        self.stop_evt = threading.Event()
        self.bar["value"] = 0
        self.set_busy(True)
        self.run_files, self.run_passes = files, set()
        self.worker = Worker(cfg, files, self.q, self.stop_evt)
        self.worker.start()

    def start_split(self):
        """On demand, for the highlighted books: re-read pages refused with RECITATION in slices (see SplitWorker)."""
        cfg = self.get_cfg()
        if not cfg:
            return
        sel = set(self.tree.selection())
        files = [f_ for f_ in self.queued_files() if f_["path"] in sel]
        if not files:
            messagebox.showerror("No files", "Select at least one queued PDF.")
            return
        for f_ in files:
            try:
                parse_range(f_["toc"])
            except ValueError:
                messagebox.showerror("TOC pages", f"Invalid TOC page range for {f_['title']}: use e.g. 6-12")
                return
        self.save_cfg(cfg)
        self.chain_files = None
        self.chain_embed = None
        self.stop_evt = threading.Event()
        self.bar["value"] = 0
        self.set_busy(True)
        self.run_files, self.run_passes = files, set()
        self.worker = SplitWorker(cfg, files, self.q, self.stop_evt)
        self.worker.start()

    def start_tess(self, files=None, tcfg=None):
        if self.worker is not None and self.worker.is_alive():
            messagebox.showerror("Busy", "A job is already running.")
            return
        standalone = files is None
        tcfg = tcfg or self.get_tess_cfg()
        if not tcfg:
            return
        files = files or self.queued_files()
        if not files:
            messagebox.showerror("No files", "Add at least one PDF.")
            return
        self.save_cfg(tcfg)
        self.stop_evt = threading.Event()
        self.bar["value"] = 0
        self.set_busy(True)
        if standalone:
            self.run_files, self.run_passes = files, set()
        self.worker = TessWorker(tcfg, files, self.q, self.stop_evt)
        self.worker.start()

    def start_embed(self, ecfg=None, rebuild=False):
        if self.worker is not None and self.worker.is_alive():
            messagebox.showerror("Busy", "A job is already running.")
            return
        if rebuild and not messagebox.askyesno("Rebuild all", "Drops every stored vector and embeds every page again "
                                               "through the API (slow, uses quota). Continue?"):
            return
        standalone = ecfg is None
        ecfg = ecfg or self.get_embed_cfg(rebuild)
        if not ecfg:
            return
        self.run_min = ecfg.get("embed_min_chars", 40)
        if standalone:
            self.run_files, self.run_passes = self.queued_files(), set()
        self.save_embed_cfg()
        self.stop_evt = threading.Event()
        self.bar["value"] = 0
        self.set_busy(True)
        self.worker = EmbedWorker(ecfg, self.q, self.stop_evt)
        self.worker.start()

    def log_run_summary(self):
        """End-of-run summary for the books of this run (see summarize_books)."""
        files, passes = self.run_files, self.run_passes
        if not files or not passes:
            return
        def opt(v):
            try:
                return int(v.get().strip())
            except (ValueError, AttributeError):
                return None
        try:
            db = sqlite3.connect(self.v_db.get().strip())
        except sqlite3.Error as e:
            self.ui_log("SUMM", f"Summary unavailable: {e}")
            return
        try:
            items = []
            for f_ in files:
                row = db.execute("SELECT id FROM books WHERE file_path=?", (f_["path"],)).fetchone()
                items.append((f_["title"] or os.path.basename(f_["path"]), row[0] if row else None))
            summarize_books(db, items, passes, opt(self.v_start) or 1, opt(self.v_end), self.run_min, self.ui_log)
        finally:
            db.close()

    def full_status(self):
        """Status of EVERY book in the database, all three passes; read-only, runs in a background thread."""
        path = self.v_db.get().strip()
        if not path or not os.path.isfile(path):
            messagebox.showerror("Database", "Database file not found: " + path)
            return
        try:
            emin = max(int(self.v_emin.get().strip()), 0)
        except ValueError:
            emin = 40
        self._status_reading = True
        self.update_status_btn()
        def work():
            try:
                db = sqlite3.connect(path)
                try:
                    rows = db.execute("SELECT title, id FROM books ORDER BY id").fetchall()
                    emit = lambda lvl, msg: self.q.put(("log", lvl, msg))
                    emit("SUMM", f"FULL DB STATUS - {len(rows)} book(s)")
                    summarize_books(db, rows, {"gemini", "tesseract", "embed"}, 1, None, emin, emit)
                finally:
                    db.close()
            except Exception as e:
                self.q.put(("log", "ERROR", f"Full DB status failed: {e}"))
            finally:
                self.q.put(("status_done",))
        threading.Thread(target=work, daemon=True).start()

    def stop(self):
        self.stop_evt.set()
        self.chain_files = None
        self.chain_embed = None
        self.ui_log("WARN", "Stop requested - finishing the current page(s) ...")

    def poll(self):
        try:
            while True:
                m = self.q.get_nowait()
                if m[0] == "log":
                    self.ui_log(m[1], m[2])
                elif m[0] == "progress":
                    _, cur, tot, txt = m
                    self.bar["maximum"], self.bar["value"] = tot, cur
                    self.lbl.config(text=f"{cur}/{tot}  {txt}"[:60])
                elif m[0] == "status_done":
                    self._status_reading = False
                    self.update_status_btn()
                elif m[0] == "done":
                    self.set_busy(False)
                    self.lbl.config(text="Idle")
                    self.ui_log("INFO", "Run finished.")
                    self.run_passes.add(m[1])
                    chained = False
                    if m[1] == "gemini" and self.chain_files and not self.stop_evt.is_set():
                        files, tcfg = self.chain_files
                        self.chain_files = None
                        self.ui_log("INFO", "Starting the Tesseract pass ...")
                        self.start_tess(files, tcfg)
                        chained = True
                    elif m[1] in ("gemini", "tesseract") and self.chain_embed and not self.stop_evt.is_set():
                        ecfg, self.chain_embed = self.chain_embed, None
                        self.ui_log("INFO", "Starting the embeddings run ...")
                        self.start_embed(ecfg)
                        chained = True
                    if not chained:
                        self.log_run_summary()
        except queue.Empty:
            pass
        self.root.after(150, self.poll)


def summarize_books(db, items, passes, first, last, min_chars, emit):
    """Table of one row per book: OCR / Tesseract / Embed status read back from the database (read-only).
    items = [(title, book_id|None)]; passes = which passes to report on ('gemini', 'tesseract', 'embed'; the
    others show a dash). Every column has a fixed width so each one can be followed vertically."""
    ok, bad, na = "\u2714", "\u2718", "\u2013"
    TW = 36                                                    # max title length (GUI right-aligns it with a tab stop)

    def one(sql, *a):
        try:
            return db.execute(sql, a).fetchone()[0] or 0
        except sqlite3.Error:
            return 0
    rows, wmax = [], 1
    for title, bid in items:
        info = db.execute("SELECT total_pages FROM books WHERE id=?", (bid,)).fetchone() if bid else None
        title = (title or "?").replace("\n", " ")
        title = title if len(title) <= TW else title[:TW - 1] + "\u2026"
        if not info:
            rows.append((title, None, None, None, None, True))
            continue
        total = info[0] or 0
        hi = min(last or total, total)
        want = max(hi - first + 1, 0)
        wmax = max(wmax, len(str(want)))
        rng = (bid, first, hi)
        cells, notes, bad_any = [None, None, None], "", False
        if "gemini" in passes:
            d = one("SELECT COUNT(*) FROM pages WHERE book_id=? AND status='done' AND pdf_page BETWEEN ? AND ?", *rng)
            fl = one("SELECT COUNT(*) FROM pages WHERE book_id=? AND status='error' AND pdf_page BETWEEN ? AND ?", *rng)
            rc = one("SELECT COUNT(*) FROM pages WHERE book_id=? AND status='error' AND finish_reason='RECITATION'"
                     " AND pdf_page BETWEEN ? AND ?", *rng)
            good = d >= want
            bad_any |= not good
            cells[0] = (ok if good else bad, d, want)
            if fl:
                notes = f"{fl} failed" + (f", {rc} RECITATION" if rc else "")
        if "tesseract" in passes:
            d = one("SELECT COUNT(DISTINCT pdf_page) FROM word_boxes WHERE book_id=? AND pdf_page BETWEEN ? AND ?", *rng)
            good = d >= want
            bad_any |= not good
            cells[1] = (ok if good else bad, d, want)
        if "embed" in passes:
            cond = "p.status='done' AND p.pdf_page BETWEEN ? AND ?"
            elig = one(f"SELECT COUNT(*) FROM pages p WHERE p.book_id=? AND {cond} AND length(p.text_norm)>=?",
                       bid, first, hi, min_chars)
            emb = one("SELECT COUNT(*) FROM page_embeddings e JOIN pages p ON p.id=e.page_id "
                      f"WHERE e.book_id=? AND {cond} AND length(p.text_norm)>=?", bid, first, hi, min_chars)
            short = one(f"SELECT COUNT(*) FROM pages p WHERE p.book_id=? AND {cond} "
                        "AND (p.text_norm IS NULL OR length(p.text_norm)<?)", bid, first, hi, min_chars)
            if elig == 0:
                cells[2] = (na, None, None)                    # nothing to embed (yet): not a success, not a gap
            else:
                good = emb >= elig and emb + short >= want
                bad_any |= not good
                cells[2] = (ok if good else bad, emb + short, want)
        rows.append((title, cells[0], cells[1], cells[2], notes, bad_any))
    # Fields are separated by TABs: the log widget places them at pixel tab stops (see App.summ_tabs), the title
    # right-aligned, so Arabic glyph widths cannot push the later columns sideways.
    def cell(c):
        if c is None:
            return "| " + na
        mark, d, want = c
        return f"| {mark} n/a" if d is None else f"| {mark} {d:>4}/{want:>4}"
    emit("SUMM", "\tBook\t| OCR\t| Tesseract\t| Embed\t| Notes")
    emit("SUMM", "\t" + "-" * TW + "\t+" + "-" * 12 + "\t+" + "-" * 12 + "\t+" + "-" * 12 + "\t+" + "-" * 22)
    complete = incomplete = 0
    for title, c0, c1, c2, notes, bad_any in rows:
        if notes is None:
            emit("SUMM", f"\t{title}\t| not stored")
        else:
            emit("SUMM", f"\t{title}\t{cell(c0)}\t{cell(c1)}\t{cell(c2)}\t| {notes}".rstrip(" |"))
        complete += not bad_any
        incomplete += bad_any
    emit("SUMM", f"RUN: {complete} complete, {incomplete} incomplete")


def headless_status(path):
    """python gemini_ocr_pipeline.py --status [file.db]  (prints the full status of every book)."""
    try:
        db = sqlite3.connect(path)
        rows = db.execute("SELECT title, id FROM books ORDER BY id").fetchall()
    except sqlite3.Error as e:
        print(f"Cannot read {path}: {e}")
        return 1
    try:
        min_chars = int(json.load(open(CFG_PATH, encoding="utf-8")).get("embed_min_chars") or 40)
    except (OSError, ValueError):
        min_chars = 40
    summarize_books(db, rows, {"gemini", "tesseract", "embed"}, 1, None, min_chars,
                    lambda lvl, msg: print(f"{lvl:<5} {msg.replace(chr(9), '  ')}", flush=True))
    db.close()
    return 0


def headless_embed(rebuild):
    """python gemini_ocr_pipeline.py --embed [--rebuild]  (settings come from ocr_pipeline_config.json)."""
    try:
        with open(CFG_PATH, encoding="utf-8") as f:
            saved = json.load(f)
    except (OSError, ValueError):
        saved = {}
    keys = (split_keys(saved.get("embed_keys")) or split_keys(saved.get("api_key"))
            or split_keys(os.environ.get("GEMINI_API_KEY", "")))
    cfg = {"db_path": saved.get("db_path") or os.path.join(APP_DIR, "ocr_library.db"),
           "base_url": saved.get("base_url") or DEFAULT_URL,
           "embed_keys": keys, "embed_model": str(saved.get("embed_model") or "gemini-embedding-2"),
           "embed_batch": min(max(int(saved.get("embed_batch") or 100), 1), 100),
           "embed_sleep": float(saved.get("embed_sleep") or 60),
           "embed_max_chars": int(saved.get("embed_max_chars") or 4000),
           "embed_min_chars": int(saved.get("embed_min_chars") or 40),
           "embed_workers": max(int(saved.get("embed_workers") or 1), 1), "embed_rebuild": rebuild}
    q, stop = queue.Queue(), threading.Event()
    w = EmbedWorker(cfg, q, stop)
    w.start()
    try:
        while w.is_alive() or not q.empty():
            try:
                m = q.get(timeout=1)
            except queue.Empty:
                continue
            if m[0] == "log":
                print(f"{m[1]:<5} {m[2]}", flush=True)
            elif m[0] == "progress":
                print(f"      {m[1]}/{m[2]} {m[3]}", flush=True)
    except KeyboardInterrupt:
        stop.set()
        w.join()
    return 0


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--clean-headings":     # headless: python script.py --clean-headings file.db
        print(f"Removed {clean_book_title_headings(sys.argv[2])} book-title headings")
        sys.exit(0)
    if len(sys.argv) == 3 and sys.argv[1] == "--renormalize":      # headless: python script.py --renormalize file.db
        print(f"Re-normalized {renormalize_db(sys.argv[2])} pages")
    elif "--status" in sys.argv:                                   # headless: full status of every book
        rest = [a for a in sys.argv[1:] if a != "--status"]
        try:
            _p = rest[0] if rest else json.load(open(CFG_PATH, encoding="utf-8")).get("db_path")
        except (OSError, ValueError):
            _p = None
        sys.exit(headless_status(_p or os.path.join(APP_DIR, "ocr_library.db")))
    elif "--embed" in sys.argv:                                    # headless embeddings run
        sys.exit(headless_embed("--rebuild" in sys.argv))
    elif "--slim" in sys.argv:                                     # headless one-time shrink
        rest = [a for a in sys.argv[1:] if a != "--slim"]
        try:
            _p = rest[0] if rest else json.load(open(CFG_PATH, encoding="utf-8")).get("db_path")
        except (OSError, ValueError):
            _p = None
        sys.exit(0 if slim_database(_p or os.path.join(APP_DIR, "ocr_library.db")) else 1)
    else:
        App().root.mainloop()
