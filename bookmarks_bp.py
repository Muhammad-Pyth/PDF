"""Bookmarks feature (the pin/bookmark button on the left rail) -- self-contained
blueprint with its OWN bookmarks.db, so pins survive library rebuilds/imports
and can be backed up independently. Same pattern as the other *_bp.py files:
no imports from app.py (no circular import), no config values needed.

A bookmark is generic and app-wide:
  kind     which section it belongs to ('book' today; 'quran', 'hadith', ...
           can be added later purely on the front end -- the server never
           interprets `ref`, it only stores it)
  ref      JSON locator object, opaque to the server (e.g. for kind='book':
           {book_id, slide_number, block_index, text}). The one exception is
           kind='scanned' (a page of a scanned PDF): {book_id (reserved OCR id),
           pdf_page, printed_page|null}; it is validated below, and ref_key must be
           'scanned:<book_id>:<pdf_page>' -- the PDF page is the identity, the printed
           page is only a display field and is never part of the key.
  ref_key  canonical string identifying the pinned spot, UNIQUE, so pinning
           the same spot twice is impossible (the second POST is a no-op that
           returns the existing row)
  title    display title (e.g. the book title), snapshot taken at pin time
  label    short location label (e.g. "ص 12"), snapshot taken at pin time
  snippet  text excerpt of the pinned spot, shown in the list
  note     optional user note

Routes:
  GET    /api/bookmarks                list (optional ?kind=)
  POST   /api/bookmarks                add (idempotent on ref_key)
  PATCH  /api/bookmarks/<id>           edit note
  DELETE /api/bookmarks/<id>           remove one
"""

import json
import sqlite3
from datetime import datetime
from pathlib import Path

from flask import Blueprint, jsonify, request

bookmarks_bp = Blueprint('bookmarks_bp', __name__)

BOOKMARKS_DB_PATH = (Path(__file__).resolve().parent / 'bookmarks.db').resolve()

_MAX_NOTE = 2000
_MAX_SNIPPET = 400
_MAX_TITLE = 300
_MAX_REF_BYTES = 8000


def _connect():
    conn = sqlite3.connect(str(BOOKMARKS_DB_PATH), timeout=15.0)
    conn.row_factory = sqlite3.Row
    return conn


def init_bookmarks_db():
    """Creates bookmarks.db/table if missing. Called at import time (cheap and
    idempotent), so app.py needs only the two registration lines."""
    conn = _connect()
    try:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.executescript("""
            CREATE TABLE IF NOT EXISTS bookmarks (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                kind TEXT NOT NULL,
                ref TEXT NOT NULL,
                ref_key TEXT NOT NULL UNIQUE,
                title TEXT NOT NULL DEFAULT '',
                label TEXT NOT NULL DEFAULT '',
                snippet TEXT NOT NULL DEFAULT '',
                note TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_bookmarks_kind ON bookmarks(kind);
        """)
        conn.commit()
    finally:
        conn.close()


def _row_to_dict(row):
    try:
        ref = json.loads(row['ref'])
    except (TypeError, ValueError):
        ref = {}
    return {
        'id': row['id'],
        'kind': row['kind'],
        'ref': ref,
        'ref_key': row['ref_key'],
        'title': row['title'],
        'label': row['label'],
        'snippet': row['snippet'],
        'note': row['note'],
        'created_at': row['created_at'],
    }


def _validate_scanned(ref, ref_key):
    """-> error string or None; normalises ref in place."""
    try:
        book_id = int(ref.get('book_id'))
        pdf_page = int(ref.get('pdf_page'))
    except (TypeError, ValueError):
        return 'scanned ref needs integer book_id and pdf_page'
    if book_id < 1 or pdf_page < 1:
        return 'book_id and pdf_page must be positive'
    if ref_key != 'scanned:%d:%d' % (book_id, pdf_page):
        return 'ref_key must be scanned:<book_id>:<pdf_page> (the PDF page, never the printed page)'
    ref['book_id'], ref['pdf_page'] = book_id, pdf_page
    pp = ref.get('printed_page')
    if pp is not None:
        try:
            ref['printed_page'] = int(pp)
        except (TypeError, ValueError):
            ref['printed_page'] = None
    ref['printed_suspect'] = bool(ref.get('printed_suspect'))
    try:                                   # click height on the page, 0..1 (optional)
        y = float(ref.get('y'))
        if y != y:
            raise ValueError
        ref['y'] = round(min(1.0, max(0.0, y)), 4)
    except (TypeError, ValueError):
        ref.pop('y', None)
    return None


def _clip(value, limit):
    return str(value or '').strip()[:limit]


init_bookmarks_db()


@bookmarks_bp.route('/api/bookmarks', methods=['GET'])
def list_bookmarks():
    kind = (request.args.get('kind') or '').strip()
    conn = _connect()
    try:
        if kind:
            rows = conn.execute(
                "SELECT * FROM bookmarks WHERE kind = ? ORDER BY id DESC", (kind,)
            ).fetchall()
        else:
            rows = conn.execute("SELECT * FROM bookmarks ORDER BY id DESC").fetchall()
        return jsonify({'bookmarks': [_row_to_dict(r) for r in rows]})
    finally:
        conn.close()


@bookmarks_bp.route('/api/bookmarks', methods=['POST'])
def add_bookmark():
    data = request.get_json(silent=True) or {}
    kind = _clip(data.get('kind'), 40)
    ref_key = _clip(data.get('ref_key'), 300)
    ref = data.get('ref')
    if not kind or not ref_key or not isinstance(ref, dict):
        return jsonify({'error': 'kind, ref_key and ref (object) are required'}), 400
    if kind == 'scanned':
        err = _validate_scanned(ref, ref_key)
        if err:
            return jsonify({'error': err}), 400
    ref_json = json.dumps(ref, ensure_ascii=False)
    if len(ref_json.encode('utf-8')) > _MAX_REF_BYTES:
        return jsonify({'error': 'ref too large'}), 400

    conn = _connect()
    try:
        existing = conn.execute(
            "SELECT * FROM bookmarks WHERE ref_key = ?", (ref_key,)
        ).fetchone()
        if existing:
            return jsonify({'bookmark': _row_to_dict(existing), 'created': False})
        cur = conn.execute(
            "INSERT INTO bookmarks (kind, ref, ref_key, title, label, snippet, note, created_at) "
            "VALUES (?,?,?,?,?,?,?,?)",
            (kind, ref_json, ref_key,
             _clip(data.get('title'), _MAX_TITLE),
             _clip(data.get('label'), 100),
             _clip(data.get('snippet'), _MAX_SNIPPET),
             _clip(data.get('note'), _MAX_NOTE),
             datetime.utcnow().isoformat())
        )
        conn.commit()
        row = conn.execute("SELECT * FROM bookmarks WHERE id = ?", (cur.lastrowid,)).fetchone()
        return jsonify({'bookmark': _row_to_dict(row), 'created': True})
    finally:
        conn.close()


@bookmarks_bp.route('/api/bookmarks/<int:bookmark_id>', methods=['PATCH'])
def update_bookmark(bookmark_id):
    data = request.get_json(silent=True) or {}
    if 'note' not in data:
        return jsonify({'error': 'note is required'}), 400
    conn = _connect()
    try:
        cur = conn.execute(
            "UPDATE bookmarks SET note = ? WHERE id = ?",
            (_clip(data.get('note'), _MAX_NOTE), bookmark_id)
        )
        conn.commit()
        if cur.rowcount == 0:
            return jsonify({'error': 'not found'}), 404
        row = conn.execute("SELECT * FROM bookmarks WHERE id = ?", (bookmark_id,)).fetchone()
        return jsonify({'bookmark': _row_to_dict(row)})
    finally:
        conn.close()


@bookmarks_bp.route('/api/bookmarks/<int:bookmark_id>', methods=['DELETE'])
def delete_bookmark(bookmark_id):
    conn = _connect()
    try:
        cur = conn.execute("DELETE FROM bookmarks WHERE id = ?", (bookmark_id,))
        conn.commit()
        return jsonify({'deleted': cur.rowcount > 0})
    finally:
        conn.close()
