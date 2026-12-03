# -*- coding: utf-8 -*-
"""Standalone, authenticated, READ-ONLY MCP server for the local reference library (v2).

Runs as its own process beside the Flask app (port 3001 vs 3000). It does NOT import app.py,
does not touch it, and never writes to the app's databases. It re-uses the app's own tool
functions from chat_bp.py (loaded as a private copy) so results match the app exactly.

Python 3.8 compatible. Needs only what the app already needs (Flask/Werkzeug, requests,
optionally sqlite-vec).

AI independence: the ONLY AI service this server may reach is Gemini *embeddings* (for semantic search).
No AI text generation is ever called - summarize_book is a Claude-driven workflow and any attempt by the
app's code to reach a generation endpoint is blocked in-process.

Safety model
- Binds 127.0.0.1 only; expose it with Pinggy (see MCP_SETUP_STANDALONE.txt).
- Auth (any one): "Authorization: Bearer <token>", OAuth 2.1 (what Claude Web uses; approval
  page asks for the token once), or the secret URL /mcp/<token>.
- App databases: SQLite URI mode=ro + PRAGMA query_only + an authorizer that DENIES every
  write / ATTACH / DDL statement. The token lives in mcp_token.txt, NOT in mcp_tool.db.
- The only thing written anywhere is mcp_tool.db (call archive + summarization progress).
- Web-search tools (web_search, read_web_page) are the only app tools not exposed.
- Email bodies / previews are redacted from the archive unless [archive] email_content = true.
"""
from __future__ import print_function

import base64
import configparser
import hashlib
import hmac
import html
import importlib.util
import json
import logging
import os
import re
import secrets
import sqlite3
import sys
import threading
import time
import uuid
from datetime import datetime
from pathlib import Path
from urllib.parse import urlencode, urlparse, parse_qsl

from flask import Flask, Response, request
from werkzeug.serving import make_server

try:                                     # Windows consoles default to cp1252; tool logs contain Arabic
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    sys.stderr.reconfigure(encoding='utf-8', errors='replace')
except Exception:
    pass

BASE_DIR = Path(__file__).resolve().parent
CHAT_BP_PATH = BASE_DIR / 'chat_bp.py'
MCP_DB_PATH = Path(os.environ.get('MCP_TOOL_DB_PATH', str(BASE_DIR / 'mcp_tool.db'))).resolve()
TOKEN_PATH = BASE_DIR / 'mcp_token.txt'
MCP_CONFIG_PATH = BASE_DIR / 'mcp_config.ini'

SERVER_NAME = 'library-readonly-mcp'
SERVER_VERSION = '5.0.0'
MODERN_VERSION = '2026-07-28'
LEGACY_VERSIONS = ('2025-11-25', '2025-06-18', '2025-03-26')
SUPPORTED_VERSIONS = (MODERN_VERSION,) + LEGACY_VERSIONS
META_VERSION_KEY = 'io.modelcontextprotocol/protocolVersion'
SEMANTIC_K_MAX = 4096                     # hard limit of sqlite-vec KNN queries

try:
    import sqlite_vec
    _VEC_OK = True
except ImportError:
    sqlite_vec = None
    _VEC_OK = False


# ──────────────────────────────────────────────────────────────────────────
# Configuration (mcp_config.ini is optional; every key has a default)
# ──────────────────────────────────────────────────────────────────────────
def _read_mcp_config():
    cp = configparser.ConfigParser(interpolation=None)
    try:
        cp.read(str(MCP_CONFIG_PATH), encoding='utf-8-sig')
    except Exception:
        pass
    return cp


_CFG_CACHE = {'mtime': None, 'cp': None}


def _mcfg():
    try:
        mt = MCP_CONFIG_PATH.stat().st_mtime
    except OSError:
        mt = None
    if _CFG_CACHE['cp'] is None or _CFG_CACHE['mtime'] != mt:
        _CFG_CACHE['cp'] = _read_mcp_config()
        _CFG_CACHE['mtime'] = mt
    return _CFG_CACHE['cp']


def _mget(section, key, default, cast=str):
    try:
        raw = _mcfg().get(section, key)
        if raw is None or str(raw).strip() == '':
            return default
        if cast is bool:
            return str(raw).strip().lower() in ('1', 'true', 'yes', 'on')
        return cast(raw)
    except Exception:
        return default


MCP_HOST = _mget('server', 'host', '127.0.0.1')
MCP_PORT = int(os.environ.get('MCP_TOOL_PORT') or _mget('server', 'port', 3001, int))
LARGE = _mget('limits', 'large_limit', 1000000, int)           # "no fixed maximum"
LARGE_TEXT = 50 * LARGE


# ──────────────────────────────────────────────────────────────────────────
# Read-only SQLite access to the app's databases
# ──────────────────────────────────────────────────────────────────────────
# sqlite3 authorizer action codes (numeric so Python 3.8 builds need no constants)
# Real protection against writes is SQLite's own read-only mode (mode=ro + query_only). This guard is a second layer that
# refuses data changes, DROP, ATTACH and maintenance statements. It must NOT refuse CREATE_* actions or the pseudo-INSERT into
# sqlite_master: older SQLite versions raise exactly those while merely OPENING a virtual table (FTS5 / sqlite-vec) for a read.
_DENY_ACTIONS = frozenset([9,                                   # DELETE
                           10, 11, 12, 13, 14, 15, 16, 17,      # DROP_*
                           18,                                  # INSERT
                           23,                                  # UPDATE
                           24, 25,                              # ATTACH, DETACH
                           26, 27, 28,                          # ALTER, REINDEX, ANALYZE
                           30])                                 # DROP_VTABLE
_SCHEMA_TABLES = ('sqlite_master', 'sqlite_schema', 'sqlite_temp_master', 'sqlite_temp_schema')
_DEBUG_AUTH = bool(os.environ.get('MCP_DEBUG_AUTH'))


def _deny_writes(action, arg1, arg2, dbname, source):
    if action in (9, 18, 23) and arg1 in _SCHEMA_TABLES:       # declaring a virtual table while reading it
        return sqlite3.SQLITE_OK
    if action in _DENY_ACTIONS:
        if _DEBUG_AUTH:
            print('[MCP] authorizer denied action=%s arg1=%s arg2=%s' % (action, arg1, arg2))
        return sqlite3.SQLITE_DENY
    return sqlite3.SQLITE_OK


def _readonly_sqlite_connect(path, timeout=30.0, vec=False):
    db_path = Path(path).resolve()
    if not db_path.is_file():
        raise IOError('database file does not exist: ' + db_path.name)
    conn = sqlite3.connect(db_path.as_uri() + '?mode=ro', uri=True, timeout=float(timeout))
    try:
        if vec:
            conn.enable_load_extension(True)
            sqlite_vec.load(conn)
            conn.enable_load_extension(False)
        conn.execute('PRAGMA query_only=ON')
        conn.execute('PRAGMA busy_timeout=30000')
        conn.set_authorizer(_deny_writes)            # last: loading the extension must not be blocked
        return conn
    except Exception:
        conn.close()
        raise


def _app_setting(key, default, cast):
    """Read one [settings] value of the app's own config.ini (read-only)."""
    cp = configparser.ConfigParser(interpolation=None)
    try:
        cp.read(str(BASE_DIR / 'config.ini'), encoding='utf-8-sig')
        if cast is bool:
            return cp.getboolean('settings', key, fallback=default)
        return cast(cp.get('settings', key, fallback=default))
    except Exception:
        return default


class _MCPReadOnlyHost(object):
    """The small slice of app.py that chat_bp's tools call, re-implemented read-only."""

    def __init__(self):
        self.base_dir = BASE_DIR
        self.db_path = (BASE_DIR / 'library.db').resolve()
        self.VEC_AVAILABLE = _VEC_OK
        self.EMBEDDING_PROVIDER = 'gemini' if _VEC_OK else None
        self._bin_warned = False

    def db_connect(self, path=None, timeout=30.0):
        if path is not None and Path(path).resolve() != self.db_path:
            raise PermissionError('MCP host permits read-only access to library.db only')
        return _readonly_sqlite_connect(self.db_path, timeout)

    def get_vec_conn(self):
        if not _VEC_OK:
            raise RuntimeError('sqlite-vec is not installed in this Python environment')
        return _readonly_sqlite_connect(self.db_path, 30.0, vec=True)

    # -- nearest-neighbour search: same two strategies as app.py (exact, or 1-bit shortlist + re-rank)
    @staticmethod
    def _exact(c, blob, k, book_ids):
        if book_ids:
            ph = ','.join('?' * len(book_ids))
            c.execute("SELECT rowid, distance FROM vec_embeddings WHERE embedding MATCH ? AND k = ? "
                      "AND book_id IN (%s) ORDER BY distance" % ph, [blob, k] + list(book_ids))
        else:
            c.execute("SELECT rowid, distance FROM vec_embeddings WHERE embedding MATCH ? AND k = ? "
                      "ORDER BY distance", (blob, k))
        return c.fetchall()

    @staticmethod
    def _binary(c, blob, k, book_ids, candidates):
        n = min(SEMANTIC_K_MAX, max(candidates, k))
        if book_ids:
            ph = ','.join('?' * len(book_ids))
            c.execute("SELECT rowid, distance FROM vec_embeddings_bin WHERE embedding MATCH "
                      "vec_quantize_binary(?) AND k = ? AND book_id IN (%s) ORDER BY distance" % ph,
                      [blob, n] + list(book_ids))
        else:
            c.execute("SELECT rowid, distance FROM vec_embeddings_bin WHERE embedding MATCH "
                      "vec_quantize_binary(?) AND k = ? ORDER BY distance", (blob, n))
        cand = c.fetchall()
        cand.sort(key=lambda r: r[1])
        ids = [r[0] for r in cand[:n]]
        if not ids:
            raise sqlite3.OperationalError('vec_embeddings_bin returned no candidates')
        scored = []
        for i in range(0, len(ids), 500):
            chunk = ids[i:i + 500]
            ph = ','.join('?' * len(chunk))
            c.execute("SELECT rowid, vec_distance_cosine(embedding, ?) FROM vec_embeddings "
                      "WHERE rowid IN (%s)" % ph, [blob] + chunk)
            scored.extend(c.fetchall())
        scored.sort(key=lambda r: r[1])
        return scored[:k]

    def vec_knn(self, cursor, query_vector, count, book_ids=None):
        if not _VEC_OK:
            raise sqlite3.OperationalError('sqlite-vec is unavailable')
        blob = sqlite_vec.serialize_float32(query_vector)
        k = max(1, min(int(count), SEMANTIC_K_MAX))
        ids = [int(x) for x in book_ids] if book_ids else None
        if _app_setting('binary_prefilter_enabled', False, bool):
            try:
                return self._binary(cursor, blob, k, ids, _app_setting('binary_prefilter_candidates', 1000, int))
            except sqlite3.OperationalError as exc:
                if not self._bin_warned:
                    self._bin_warned = True
                    print('[MCP] binary prefilter unavailable (%s); using exact search' % exc)
        return self._exact(cursor, blob, k, ids)

    @staticmethod
    def normalize_arabic(text):
        digit_map = dict((0x0660 + i, 0x30 + i) for i in range(10))
        digit_map.update(dict((0x06F0 + i, 0x30 + i) for i in range(10)))
        text = str(text).translate(digit_map)
        text = re.sub(r'[\u064B-\u065F\u0670\u0640]', '', text)
        text = re.sub(r'[\u0622\u0623\u0625]', '\u0627', text)
        text = text.replace('\u0649', '\u064A')
        text = re.sub(r'[\u200B-\u200F\u202A-\u202E\uFEFF]', '', text)
        text = re.sub(r'[:\.،؛؟!()\[\]«»]', '', text)
        return text.strip()

    @staticmethod
    def build_fts_match(normalized_query, prefix=True, exact_phrase=False):
        to_arabic_digits = dict((0x30 + i, 0x0660 + i) for i in range(10))
        words = re.findall(r'\S+', normalized_query)
        if not words:
            return None

        def variants(text):
            arabic = text.translate(to_arabic_digits)
            return [text, arabic] if arabic != text else [text]
        if exact_phrase:
            phrases = ['"%s"' % v.replace('"', '""') for v in variants(' '.join(words))]
            return phrases[0] if len(phrases) == 1 else '(' + ' OR '.join(phrases) + ')'
        parts = []
        for i, word in enumerate(words):
            star = '*' if prefix and i == len(words) - 1 else ''
            terms = ['"%s"%s' % (v.replace('"', '""'), star) for v in variants(word)]
            parts.append(terms[0] if len(terms) == 1 else '(' + ' OR '.join(terms) + ')')
        return (' AND ' if any(x.startswith('(') for x in parts) else ' ').join(parts)

    @staticmethod
    def escape_like(value):
        return value.replace('\\', '\\\\').replace('%', r'\%').replace('_', r'\_')

    @staticmethod
    def _ar_sort_key(value):
        text = re.sub(r'[\u064B-\u0652\u0670\u0640\u06D6-\u06ED]', '', value or '')
        for source, target in (('أ', 'ا'), ('إ', 'ا'), ('آ', 'ا'), ('ٱ', 'ا'),
                               ('ى', 'ي'), ('ئ', 'ي'), ('ؤ', 'و'), ('ة', 'ه')):
            text = text.replace(source, target)
        text = ' '.join(text.split())
        return text[2:].lstrip() if text.startswith('ال') else text


_HOST = _MCPReadOnlyHost()
_MAIN = sys.modules.get('__main__')
if _MAIN is not None:                                  # chat_bp._host() looks for these on __main__
    for _a in ('db_connect', 'get_vec_conn', 'vec_knn', 'normalize_arabic',
               'build_fts_match', 'escape_like', '_ar_sort_key'):
        setattr(_MAIN, _a, getattr(_HOST, _a))
    _MAIN.VEC_AVAILABLE = _HOST.VEC_AVAILABLE
    _MAIN.EMBEDDING_PROVIDER = _HOST.EMBEDDING_PROVIDER


# ──────────────────────────────────────────────────────────────────────────
# mcp_tool.db: call archive + summarization progress (permanent, re-created if absent)
# ──────────────────────────────────────────────────────────────────────────
_DB_LOCK = threading.RLock()
_SCHEMA = """
CREATE TABLE IF NOT EXISTS mcp_tool_calls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    call_id TEXT NOT NULL UNIQUE,
    occurred_at TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    arguments_json TEXT NOT NULL,
    result_json TEXT NOT NULL DEFAULT '',
    is_error INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'done',
    finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_mcp_tool_calls_time ON mcp_tool_calls(occurred_at, id);
CREATE INDEX IF NOT EXISTS idx_mcp_tool_calls_name ON mcp_tool_calls(tool_name, id);
CREATE TABLE IF NOT EXISTS mcp_summary_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id INTEGER NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    first_page INTEGER NOT NULL,
    last_page INTEGER NOT NULL,
    next_page INTEGER NOT NULL,
    partials TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'running',
    final_summary TEXT NOT NULL DEFAULT '',
    created TEXT NOT NULL,
    updated TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_mcp_summary_book ON mcp_summary_runs(book_id, status, id);
"""


def _utc_now():
    return datetime.utcnow().strftime('%Y-%m-%dT%H:%M:%SZ')


def _open_mcp_db():
    with _DB_LOCK:
        MCP_DB_PATH.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(MCP_DB_PATH), timeout=30.0)
        try:
            conn.executescript(_SCHEMA)
            cols = [r[1] for r in conn.execute('PRAGMA table_info(mcp_tool_calls)')]
            for col, ddl in (('status', "ALTER TABLE mcp_tool_calls ADD COLUMN status TEXT NOT NULL DEFAULT 'done'"),
                             ('finished_at', 'ALTER TABLE mcp_tool_calls ADD COLUMN finished_at TEXT')):
                if col not in cols:
                    conn.execute(ddl)
            scols = [r[1] for r in conn.execute('PRAGMA table_info(mcp_summary_runs)')]
            if 'state' not in scols:
                conn.execute("ALTER TABLE mcp_summary_runs ADD COLUMN state TEXT NOT NULL DEFAULT '{}'")
            conn.commit()
            return conn
        except Exception:
            conn.close()
            raise


def _safe_int(value, default, low, high):
    try:
        value = int(value)
    except (TypeError, ValueError):
        return default
    return max(low, min(high, value))


def _record_start(tool_name, arguments):
    conn = _open_mcp_db()
    try:
        cur = conn.execute(
            "INSERT INTO mcp_tool_calls(call_id, occurred_at, tool_name, arguments_json, status) VALUES(?,?,?,?, 'running')",
            (str(uuid.uuid4()), _utc_now(), tool_name, json.dumps(arguments or {}, ensure_ascii=False, default=str)))
        conn.commit()
        return cur.lastrowid
    finally:
        conn.close()


def _archive_email_content():
    env = os.environ.get('MCP_ARCHIVE_EMAIL_CONTENT')
    if env is not None:
        return env.strip().lower() in ('1', 'true', 'yes', 'on')
    return _mget('archive', 'email_content', False, bool)


def _redact_for_archive(tool_name, result):
    """Email bodies and previews go to Claude as usual but are NOT kept in mcp_tool.db (opt-in to keep)."""
    if tool_name not in ('read_email', 'search_mailbox') or _archive_email_content() or not isinstance(result, dict):
        return result
    out = json.loads(json.dumps(result, ensure_ascii=False, default=str))
    if 'body' in out:
        out['body'] = '[EMAIL BODY NOT KEPT IN THE MCP ARCHIVE]'
    for item in out.get('results') or []:
        if isinstance(item, dict) and 'preview' in item:
            item['preview'] = '[EMAIL PREVIEW NOT KEPT IN THE MCP ARCHIVE]'
    return out


def _record_finish(row_id, result, is_error, duration_ms, archive_result=True, tool_name=''):
    if archive_result:
        payload = json.dumps(_redact_for_archive(tool_name, result), ensure_ascii=False, default=str)
    else:
        payload = json.dumps({'note': 'History retrieval result not duplicated in archive.'})
    conn = _open_mcp_db()
    try:
        conn.execute("UPDATE mcp_tool_calls SET result_json=?, is_error=?, duration_ms=?, status='done', finished_at=? WHERE id=?",
                     (payload, 1 if is_error else 0, int(duration_ms), _utc_now(), row_id))
        conn.commit()
    finally:
        conn.close()


def _mark_interrupted():
    conn = _open_mcp_db()
    try:
        conn.execute("UPDATE mcp_tool_calls SET status='interrupted', finished_at=? WHERE status='running'", (_utc_now(),))
        conn.commit()
    finally:
        conn.close()


def _history_search(args):
    clauses, values = [], []
    for key, col, op in (('tool_name', 'tool_name', '='), ('since', 'occurred_at', '>='), ('until', 'occurred_at', '<=')):
        v = str(args.get(key) or '').strip()
        if v:
            clauses.append('%s %s ?' % (col, op))
            values.append(v)
    contains = str(args.get('contains') or '').strip()
    if contains:
        clauses.append("(arguments_json LIKE ? ESCAPE '\\' OR result_json LIKE ? ESCAPE '\\')")
        pat = '%' + contains.replace('\\', '\\\\').replace('%', '\\%').replace('_', '\\_') + '%'
        values += [pat, pat]
    where = (' WHERE ' + ' AND '.join(clauses)) if clauses else ''
    limit = _safe_int(args.get('limit'), 20, 1, 1000)
    offset = _safe_int(args.get('offset'), 0, 0, 10 ** 9)
    conn = _open_mcp_db()
    try:
        total = conn.execute('SELECT COUNT(*) FROM mcp_tool_calls' + where, values).fetchone()[0]
        rows = conn.execute('SELECT id, occurred_at, tool_name, arguments_json, is_error, duration_ms, status '
                            'FROM mcp_tool_calls' + where + ' ORDER BY id DESC LIMIT ? OFFSET ?',
                            values + [limit, offset]).fetchall()
    finally:
        conn.close()
    return {'total_matches': total, 'returned': len(rows), 'offset': offset,
            'calls': [{'call_id': r[0], 'timestamp': r[1], 'tool': r[2], 'arguments': json.loads(r[3]),
                       'is_error': bool(r[4]), 'duration_ms': r[5], 'status': r[6]} for r in rows],
            'note': 'Use read_mcp_history_entry with call_id to retrieve a complete saved result.'}


def _history_read(args):
    cid = _safe_int(args.get('call_id'), -1, 1, 10 ** 9)
    if cid < 1:
        return {'error': 'call_id must be a positive numeric ID returned by get_mcp_history'}
    conn = _open_mcp_db()
    try:
        r = conn.execute('SELECT id, occurred_at, tool_name, arguments_json, result_json, is_error, duration_ms, status '
                         'FROM mcp_tool_calls WHERE id=?', (cid,)).fetchone()
    finally:
        conn.close()
    if r is None:
        return {'error': 'no archived MCP call with that call_id'}
    return {'call_id': r[0], 'timestamp': r[1], 'tool': r[2], 'arguments': json.loads(r[3]),
            'result': json.loads(r[4]) if r[4] else None, 'is_error': bool(r[5]), 'duration_ms': r[6], 'status': r[7]}


def _summary_run_info(args):
    """get_summary_run: list runs, or return one run (optionally with every partial summary)."""
    conn = _open_mcp_db()
    conn.row_factory = sqlite3.Row
    try:
        run_id = args.get('run_id')
        book_id = args.get('book_id')
        if run_id in (None, '', 0) and book_id in (None, '', 0):
            rows = conn.execute('SELECT id, book_id, title, first_page, last_page, next_page, status, created, updated, '
                                'partials, length(final_summary) AS fl FROM mcp_summary_runs ORDER BY id DESC LIMIT ?',
                                (_safe_int(args.get('limit'), 50, 1, 1000),)).fetchall()
            return {'runs': [{'run_id': r['id'], 'book_id': r['book_id'], 'title': r['title'],
                              'pages': '%s-%s' % (r['first_page'], r['last_page']), 'next_page': r['next_page'],
                              'status': r['status'], 'chunks_done': len(json.loads(r['partials'] or '[]')),
                              'has_final_summary': bool(r['fl']), 'updated': r['updated']} for r in rows]}
        if run_id not in (None, '', 0):
            row = conn.execute('SELECT * FROM mcp_summary_runs WHERE id=?', (_safe_int(run_id, -1, 1, 10 ** 9),)).fetchone()
        else:
            row = conn.execute('SELECT * FROM mcp_summary_runs WHERE book_id=? ORDER BY id DESC LIMIT 1',
                               (_safe_int(book_id, -1, 1, 10 ** 9),)).fetchone()
    finally:
        conn.close()
    if row is None:
        return {'error': 'no such summary run'}
    partials = json.loads(row['partials'] or '[]')
    out = {'run_id': row['id'], 'book_id': row['book_id'], 'title': row['title'],
           'pages': '%s-%s' % (row['first_page'], row['last_page']), 'next_page': row['next_page'],
           'status': row['status'], 'chunks_done': len(partials), 'updated': row['updated'],
           'final_summary': row['final_summary'] or None}
    if args.get('include_partials'):
        out['partial_summaries'] = [{'pages': '%s-%s' % (p.get('a'), p.get('b')), 'summary': p.get('text')} for p in partials]
    return out


# ──────────────────────────────────────────────────────────────────────────
# Access token + OAuth (stateless, signed; nothing about auth lives in mcp_tool.db)
# ──────────────────────────────────────────────────────────────────────────
_TOKEN_LOCK = threading.Lock()
_TOKEN_CACHE = {'mtime': None, 'value': None}


def _access_token():
    """The one secret: mcp_token.txt (created on first start). Deleting it rotates every credential."""
    with _TOKEN_LOCK:
        try:
            mt = TOKEN_PATH.stat().st_mtime
        except OSError:
            mt = None
        if mt is not None and _TOKEN_CACHE['mtime'] == mt and _TOKEN_CACHE['value']:
            return _TOKEN_CACHE['value']
        value = ''
        if mt is not None:
            value = TOKEN_PATH.read_text(encoding='utf-8').strip()
        if not value:
            value = secrets.token_urlsafe(40)
            TOKEN_PATH.write_text(value + '\n', encoding='utf-8')
            try:
                os.chmod(str(TOKEN_PATH), 0o600)
            except Exception:
                pass
            print('\n[MCP] A new access token was created in mcp_token.txt')
        _TOKEN_CACHE['mtime'] = TOKEN_PATH.stat().st_mtime
        _TOKEN_CACHE['value'] = value
        return value


def _b64(data):
    return base64.urlsafe_b64encode(data).rstrip(b'=').decode('ascii')


def _b64d(text):
    return base64.urlsafe_b64decode(text + '=' * (-len(text) % 4))


def _sign_key():
    return hashlib.sha256(b'mcp-oauth-v1|' + _access_token().encode('utf-8')).digest()


def _mint(typ, payload, ttl):
    body = dict(payload)
    body.update({'typ': typ, 'exp': int(time.time() + ttl), 'jti': secrets.token_hex(8)})
    raw = _b64(json.dumps(body, separators=(',', ':'), sort_keys=True).encode('utf-8'))
    return raw + '.' + _b64(hmac.new(_sign_key(), raw.encode('ascii'), hashlib.sha256).digest())


def _verify(token, typ):
    try:
        raw, sig = token.split('.', 1)
        good = _b64(hmac.new(_sign_key(), raw.encode('ascii'), hashlib.sha256).digest())
        if not hmac.compare_digest(sig, good):
            return None
        body = json.loads(_b64d(raw).decode('utf-8'))
        if body.get('typ') != typ or body.get('exp', 0) < time.time():
            return None
        return body
    except Exception:
        return None


_USED_CODES = {}
_FAILS = []
_FAIL_LOCK = threading.Lock()


def _throttle():
    """Slow repeated wrong guesses down (never lock anyone out: behind a tunnel every visitor shares one
    address, so a lock-out would let a stranger block the owner). The token has ~240 bits; guessing is hopeless."""
    now = time.time()
    with _FAIL_LOCK:
        _FAILS[:] = [t for t in _FAILS if now - t < 600]
        n = len(_FAILS)
    if n >= 5:
        time.sleep(min(0.3 * (n - 4), 3.0))


def _note_failure():
    with _FAIL_LOCK:
        _FAILS.append(time.time())


def _bearer_ok(value):
    expected = _access_token()
    return hmac.compare_digest(value, expected) or _verify(value, 'access') is not None


def _authorized(path_secret=None):
    header = request.headers.get('Authorization', '')
    if header.startswith('Bearer ') and _bearer_ok(header[7:].strip()):
        return True
    if path_secret is not None and _mget('auth', 'allow_url_secret', True, bool):
        return hmac.compare_digest(path_secret, _access_token())
    return False


def _base_url():
    fixed = _mget('server', 'public_base_url', '').rstrip('/')
    if fixed:
        return fixed
    proto = (request.headers.get('X-Forwarded-Proto') or '').split(',')[0].strip()
    host = (request.headers.get('X-Forwarded-Host') or request.host or '').split(',')[0].strip()
    if not proto:
        proto = 'http' if host.split(':')[0] in ('localhost', '127.0.0.1', '[::1]') else 'https'
    return '%s://%s' % (proto, host)


def _redirect_ok(uri):
    p = urlparse(uri or '')
    host = (p.hostname or '').lower()
    extra = [h.strip().lower() for h in _mget('auth', 'extra_redirect_hosts', '').split(',') if h.strip()]
    if p.scheme == 'https' and (host in ('claude.ai', 'claude.com') or host.endswith('.claude.ai')
                                or host.endswith('.claude.com') or host in extra):
        return True
    return p.scheme == 'http' and host in ('localhost', '127.0.0.1', '::1')


def _json(obj, status=200, headers=None):
    resp = Response(json.dumps(obj, ensure_ascii=False, default=str), status=status, mimetype='application/json')
    for k, v in (headers or {}).items():
        resp.headers[k] = v
    return resp


def _cors(resp):
    resp.headers['Access-Control-Allow-Origin'] = '*'
    resp.headers['Access-Control-Allow-Headers'] = 'Authorization, Content-Type, MCP-Protocol-Version, Mcp-Method, Mcp-Name'
    resp.headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS'
    resp.headers['Cache-Control'] = 'no-store'
    return resp


MCP_APP = Flask('library_readonly_mcp')


@MCP_APP.route('/.well-known/oauth-protected-resource', methods=['GET', 'OPTIONS'])
@MCP_APP.route('/.well-known/oauth-protected-resource/mcp', methods=['GET', 'OPTIONS'])
def oauth_resource_meta():
    base = _base_url()
    return _cors(_json({'resource': base + '/mcp', 'authorization_servers': [base],
                        'bearer_methods_supported': ['header']}))


@MCP_APP.route('/.well-known/oauth-authorization-server', methods=['GET', 'OPTIONS'])
@MCP_APP.route('/.well-known/oauth-authorization-server/mcp', methods=['GET', 'OPTIONS'])
@MCP_APP.route('/.well-known/openid-configuration', methods=['GET', 'OPTIONS'])
def oauth_server_meta():
    base = _base_url()
    return _cors(_json({
        'issuer': base, 'authorization_endpoint': base + '/authorize', 'token_endpoint': base + '/token',
        'registration_endpoint': base + '/register', 'response_types_supported': ['code'],
        'grant_types_supported': ['authorization_code', 'refresh_token'],
        'code_challenge_methods_supported': ['S256'],
        'token_endpoint_auth_methods_supported': ['none', 'client_secret_post'],
        'scopes_supported': ['mcp']}))


@MCP_APP.route('/register', methods=['POST', 'OPTIONS'])
def oauth_register():
    if request.method == 'OPTIONS':
        return _cors(Response(status=204))
    body = request.get_json(silent=True) or {}
    uris = body.get('redirect_uris') or []
    if not isinstance(uris, list) or not uris or not all(isinstance(u, str) and _redirect_ok(u) for u in uris):
        return _cors(_json({'error': 'invalid_redirect_uri'}, 400))
    cid = _mint('client', {'ru': uris}, 10 * 365 * 86400)
    return _cors(_json({'client_id': cid, 'client_id_issued_at': int(time.time()), 'redirect_uris': uris,
                        'token_endpoint_auth_method': 'none', 'grant_types': ['authorization_code', 'refresh_token'],
                        'response_types': ['code'], 'client_name': body.get('client_name', 'client')}, 201))


_PAGE = ('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
         '<title>Authorize</title><body style="font-family:system-ui;max-width:30rem;margin:12vh auto;padding:0 1rem">'
         '<h2>Library MCP</h2><p>%s</p>%s</body>')


@MCP_APP.route('/authorize', methods=['GET', 'POST'])
def oauth_authorize():
    if request.method == 'GET':
        q = request.args
        cid, ru = q.get('client_id', ''), q.get('redirect_uri', '')
        if q.get('response_type') != 'code' or not ru or not _redirect_ok(ru):
            return Response(_PAGE % ('Invalid authorization request.', ''), 400)
        if q.get('code_challenge_method', 'S256') != 'S256' or not q.get('code_challenge'):
            return Response(_PAGE % ('PKCE (S256) is required.', ''), 400)
        reg = _verify(cid, 'client') if cid else None
        if reg is not None and ru not in reg.get('ru', []):
            return Response(_PAGE % ('redirect_uri does not match the registered client.', ''), 400)
        blob = _mint('authreq', {'cid': cid, 'ru': ru, 'cc': q.get('code_challenge'), 'st': q.get('state', '')}, 600)
        form = ('<form method="post"><input type="hidden" name="req" value="%s">'
                '<input type="password" name="passcode" placeholder="Access token" autofocus required '
                'style="width:100%%;padding:.6rem;font-size:1rem"><p><button style="padding:.6rem 1.2rem;font-size:1rem">'
                'Allow access</button></p></form>' % html.escape(blob))
        return Response(_PAGE % ('Enter the access token from <code>mcp_token.txt</code> to let Claude use this '
                                 'read-only library connector.', form), 200, mimetype='text/html')
    _throttle()
    req = _verify(request.form.get('req', ''), 'authreq')
    if req is None:
        return Response(_PAGE % ('This page expired; start again from Claude.', ''), 400)
    if not hmac.compare_digest(request.form.get('passcode', '').strip(), _access_token()):
        _note_failure()
        return Response(_PAGE % ('Wrong token.', ''), 403)
    code = _mint('code', {'cid': req['cid'], 'ru': req['ru'], 'cc': req['cc']}, 300)
    params = {'code': code}
    if req.get('st'):
        params['state'] = req['st']
    sep = '&' if '?' in req['ru'] else '?'
    resp = Response(status=302)
    resp.headers['Location'] = req['ru'] + sep + urlencode(params)
    resp.headers['Cache-Control'] = 'no-store'
    return resp


def _issue_tokens():
    return {'access_token': _mint('access', {}, 12 * 3600), 'token_type': 'Bearer', 'expires_in': 12 * 3600,
            'refresh_token': _mint('refresh', {}, 180 * 86400), 'scope': 'mcp'}


@MCP_APP.route('/token', methods=['POST', 'OPTIONS'])
def oauth_token():
    if request.method == 'OPTIONS':
        return _cors(Response(status=204))
    f = request.form
    grant = f.get('grant_type')
    if grant == 'authorization_code':
        code = _verify(f.get('code', ''), 'code')
        verifier = f.get('code_verifier', '')
        if code is None or code['jti'] in _USED_CODES:
            return _cors(_json({'error': 'invalid_grant'}, 400))
        challenge = _b64(hashlib.sha256(verifier.encode('ascii', 'ignore')).digest())
        if (f.get('redirect_uri') != code['ru'] or not verifier
                or not hmac.compare_digest(challenge, code['cc'])
                or (f.get('client_id') and code['cid'] and f.get('client_id') != code['cid'])):
            return _cors(_json({'error': 'invalid_grant'}, 400))
        _USED_CODES[code['jti']] = time.time()
        for k in [k for k, t in _USED_CODES.items() if time.time() - t > 600]:
            _USED_CODES.pop(k, None)
        return _cors(_json(_issue_tokens()))
    if grant == 'refresh_token':
        if _verify(f.get('refresh_token', ''), 'refresh') is None:
            return _cors(_json({'error': 'invalid_grant'}, 400))
        return _cors(_json(_issue_tokens()))
    return _cors(_json({'error': 'unsupported_grant_type'}, 400))


# ──────────────────────────────────────────────────────────────────────────
# Loading the app's tool functions (private copy of chat_bp.py)
# ──────────────────────────────────────────────────────────────────────────
_RUNTIME = None
_RUNTIME_LOCK = threading.Lock()
_INI_CACHE = {'key': None, 'cp': None}
_SUM_LOCK = threading.RLock()
WEB_TOOLS = frozenset(['web_search', 'read_web_page'])          # the only app tools that are NOT exposed


def _overrides():
    ov = {}
    for k in ('list_titles_max', 'find_books_max', 'mail_results_max', 'm3ajim_results_max', 'quran_results_max',
              'hadith_results_max', 'dorar_results_max', 'book_match_candidates', 'scope_max_books',
              'heading_candidates', 'm3ajim_fts_candidates', 'quran_calls', 'hadith_calls', 'dorar_calls',
              'summarize_max_pages'):
        ov[k] = LARGE
    for k in ('email_read_chars', 'email_read_chars_max', 'm3ajim_read_chars', 'm3ajim_read_chars_max',
              'tafsir_read_chars', 'hadith_read_chars', 'dorar_read_chars'):
        ov[k] = LARGE_TEXT
    ov['m3ajim_search_seconds'] = 0
    return ov


def _mcp_ini():
    """The app's config.ini, plus the MCP overrides: counts/rounds/maximums lifted, DEFAULTS untouched
    (so a call that gives no max_results behaves exactly as in the app)."""
    def mt(p):
        try:
            return p.stat().st_mtime
        except OSError:
            return None
    key = (mt(BASE_DIR / 'config.ini'), mt(MCP_CONFIG_PATH))
    if _INI_CACHE['key'] != key or _INI_CACHE['cp'] is None:
        cp = configparser.ConfigParser(interpolation=None)
        cp.read(str(BASE_DIR / 'config.ini'), encoding='utf-8-sig')
        if not cp.has_section('chat'):
            cp.add_section('chat')
        for k, v in _overrides().items():
            cp.set('chat', k, str(v))
        sc = _mget('scanned', 'enabled', '', str).strip().lower()      # blank = follow the app's [chat] scanned_tools
        if sc in ('1', 'true', 'yes', 'on', '0', 'false', 'no', 'off'):
            cp.set('chat', 'scanned_tools', '1' if sc in ('1', 'true', 'yes', 'on') else '0')
        _INI_CACHE['key'], _INI_CACHE['cp'] = key, cp
    return _INI_CACHE['cp']


def _load_runtime():
    global _RUNTIME
    with _RUNTIME_LOCK:
        if _RUNTIME is not None:
            return _RUNTIME
        if not CHAT_BP_PATH.exists():
            raise RuntimeError('chat_bp.py was not found beside mcp_server.py')
        spec = importlib.util.spec_from_file_location('mcp_chat_bp_runtime', str(CHAT_BP_PATH))
        module = importlib.util.module_from_spec(spec)
        sys.modules['mcp_chat_bp_runtime'] = module
        spec.loader.exec_module(module)
        module._ini = _mcp_ini
        if os.environ.get('MCP_GEMINI_BASE'):                      # test hook only
            module.GEMINI_BASE = os.environ['MCP_GEMINI_BASE']

        def mail_conn():
            if not module.MAILBOX_DB.is_file():
                return None
            return module._ro(_readonly_sqlite_connect(module.MAILBOX_DB, module._cv('mailbox_db_timeout', 10, float, lo=1)))

        def m3ajim_conn():
            path = module._m3ajim_path()
            if not path.is_file():
                return None
            conn = _readonly_sqlite_connect(path, module._cv('m3ajim_db_timeout', 10, float, lo=1))
            conn.row_factory = sqlite3.Row
            return module._ro(conn, module._cv('m3ajim_search_seconds', 0, float, lo=0))

        def ro_open(path, turn):                                    # Quran / Hadith databases
            conn = _readonly_sqlite_connect(path)
            conn.row_factory = sqlite3.Row
            return module._ro(conn, turn.cfg['search_seconds'])

        def ocr_conn(vec=False, seconds=0):                         # scanned documents (ocr_library.db): read-only, like the others
            ocr = module._ocr_mod()
            if ocr is None:
                raise RuntimeError('scanned documents are not available')
            conn = _readonly_sqlite_connect(ocr.cfg()['db_path'], module._cv('ocr_db_timeout', 10, float, lo=1), vec=bool(vec))
            conn.row_factory = sqlite3.Row
            return module._ro(conn, seconds)

        module._mail_conn, module._m3ajim_conn, module._ro_open = mail_conn, m3ajim_conn, ro_open
        module._ocr_conn = ocr_conn

        # No AI text generation, ever: block the app's generation helpers and any request to a generation endpoint.
        def no_ai(*a, **k):
            raise RuntimeError('AI text generation is disabled in the MCP server (only Gemini embeddings are allowed)')
        module._stream_model = no_ai
        module._stream_with_fallback = no_ai
        _real_post = module.requests.post

        def guarded_post(url, *a, **k):
            if 'generateContent' in str(url) or 'streamGenerateContent' in str(url):
                raise RuntimeError('AI text generation is disabled in the MCP server (only Gemini embeddings are allowed)')
            return _real_post(url, *a, **k)
        module.requests.post = guarded_post
        _RUNTIME = module
        return module


def _runtime_config(module):
    cfg = module._cfg()
    cfg['lib_searches'] = LARGE
    cfg['read_calls'] = LARGE
    cfg['rounds'] = LARGE
    cfg['results_max'] = LARGE                       # per_search (the default count) stays as in the app
    cfg['search_seconds'] = 0
    cfg['read_max_pages'] = _mget('limits', 'read_max_pages', 200, int)
    cfg['read_max_chars'] = _mget('limits', 'read_max_chars', 400000, int)
    pc = _mget('limits', 'passage_chars', 0, int)
    if pc > 0:
        cfg['passage_cap'] = pc
    return cfg


# ---- Claude-driven summarization (no AI is called by the server; it only keeps the cursor + the summaries) --------
SUM_MAX_PAGES = 50
SUM_MAX_CHARS = 500000
_SUM_FIELDS = ('book', 'book_id', 'from_page', 'to_page', 'focus', 'chunk_pages', 'chunk_chars', 'progress_key',
               'summary', 'merge_summary', 'final_summary', 'restart')


def _merge_batch_size():
    return max(2, _mget('summary', 'merge_batch', 8, int))


def _rec_from_row(row):
    rec = dict(row)
    rec['partials'] = json.loads(rec.get('partials') or '[]')
    try:
        rec['state'] = json.loads(rec.get('state') or '{}')
    except ValueError:
        rec['state'] = {}
    return rec


def _rec_load(rid=None, book_id=None):
    conn = _open_mcp_db()
    conn.row_factory = sqlite3.Row
    try:
        if rid is not None:
            row = conn.execute('SELECT * FROM mcp_summary_runs WHERE id=?', (rid,)).fetchone()
        elif book_id is not None:
            row = conn.execute("SELECT * FROM mcp_summary_runs WHERE status='running' AND book_id=? ORDER BY id DESC LIMIT 1", (book_id,)).fetchone()
        else:
            row = conn.execute("SELECT * FROM mcp_summary_runs WHERE status='running' ORDER BY updated DESC, id DESC LIMIT 1").fetchone()
    finally:
        conn.close()
    return _rec_from_row(row) if row else None


def _rec_create(book_id, title, first, last, state):
    now = _utc_now()
    conn = _open_mcp_db()
    try:
        rid = conn.execute("INSERT INTO mcp_summary_runs(book_id, title, first_page, last_page, next_page, partials, status, created, updated, state) "
                           "VALUES (?,?,?,?,?, '[]', 'running', ?, ?, ?)",
                           (book_id, title, first, last, first, now, now, json.dumps(state, ensure_ascii=False))).lastrowid
        conn.commit()
        return rid
    finally:
        conn.close()


def _rec_save(rec):
    conn = _open_mcp_db()
    try:
        conn.execute('UPDATE mcp_summary_runs SET next_page=?, partials=?, status=?, final_summary=?, updated=?, state=? WHERE id=?',
                     (rec['next_page'], json.dumps(rec['partials'], ensure_ascii=False), rec['status'], rec.get('final_summary') or '',
                      _utc_now(), json.dumps(rec['state'], ensure_ascii=False), rec['id']))
        conn.commit()
    finally:
        conn.close()


def _rec_supersede(rid):
    conn = _open_mcp_db()
    try:
        conn.execute("UPDATE mcp_summary_runs SET status='superseded', updated=? WHERE id=?", (_utc_now(), rid))
        conn.commit()
    finally:
        conn.close()


def _progress(rec):
    first, last = rec['first_page'], rec['last_page']
    done = max(0, min(rec['next_page'], last + 1) - first)
    return {'book': rec['title'], 'pages': '%d-%d' % (first, last), 'next_page': rec['next_page'],
            'chunks_saved': len(rec['partials']), 'percent_read': int(100 * done / max(1, last - first + 1)),
            'stage': rec['state'].get('stage')}


def _key(rec):
    return 'run-%d' % rec['id']


def _chunk_payload(module, cfg, rec):
    """Pages for the NEXT unsaved chunk. Idempotent: until the summary is saved the same range is returned again."""
    st = rec['state']
    turn = module._Turn(cfg)
    turn.conv_id = None
    conn = module._read_conn(turn)
    try:
        if st.get('pending'):
            a, b = st['pending']['from'], st['pending']['to']
            rows = module._page_rows(conn, rec['book_id'], a, b)
        else:
            cp = max(1, min(SUM_MAX_PAGES, int(st.get('chunk_pages') or 10)))
            cc = max(1000, min(SUM_MAX_CHARS, int(st.get('chunk_chars') or 60000)))
            raw = module._chunk_rows(conn, rec['book_id'], rec['next_page'], rec['last_page'], cp)
            if not raw:
                return None
            rows, used = [], 0
            for r in raw:                                   # the first page is always taken whole
                n = len(r[1] or '')
                if rows and used + n > cc:
                    break
                rows.append(r)
                used += n
            if not rows:
                return None
            st['pending'] = {'from': rows[0][0], 'to': rows[-1][0]}
            _rec_save(rec)
    finally:
        conn.close()
    word = module._page_word(rec['book_id'])                    # 'صفحة' for a book, 'صفحة PDF' for a scanned document
    body = '\n\n'.join('[%s %s]\n%s' % (word, r[0], r[1] or '') for r in rows)
    return {'progress_key': _key(rec), 'stage': 'reading', 'pages': '%s-%s' % (rows[0][0], rows[-1][0]), 'page_count': len(rows),
            'chars': len(body), 'text': body, 'progress': _progress(rec),
            'instruction': ('Summarize ONLY these pages, faithfully and in detail, in the language of the text%s. Then call summarize_book '
                            'action=save_chunk_summary with this progress_key and your summary; the next chunk is returned in that reply.'
                            % ((' (focus: %s)' % st['focus']) if st.get('focus') else ''))}


def _begin_merge(rec):
    st = rec['state']
    items = [{'a': p['a'], 'b': p['b'], 'text': p['text']} for p in rec['partials']]
    st['pending'] = None
    if len(items) <= _merge_batch_size():
        st['stage'], st['final_items'], st['merge'] = 'finalizing', items, None
    else:
        st['stage'], st['merge'] = 'merging', {'items': items, 'cursor': 0, 'out': [], 'pending': None}


def _merge_payload(rec):
    st = rec['state']
    m = st['merge']
    if m['pending'] is None:
        m['pending'] = [m['cursor'], min(len(m['items']), m['cursor'] + _merge_batch_size())]
        _rec_save(rec)
    lo, hi = m['pending']
    return {'progress_key': _key(rec), 'stage': 'merging', 'batch': [{'pages': '%d-%d' % (i['a'], i['b']), 'summary': i['text']} for i in m['items'][lo:hi]],
            'batch_position': '%d-%d of %d' % (lo + 1, hi, len(m['items'])), 'progress': _progress(rec),
            'instruction': ('Merge these adjacent summaries into ONE coherent section summary that keeps the arguments, evidence, terms, names and '
                            'page ranges and adds nothing new. Then call summarize_book action=save_merge_summary with this progress_key and merge_summary; '
                            'the next batch (or the final material) is returned in that reply.')}


def _final_payload(rec):
    st = rec['state']
    return {'progress_key': _key(rec), 'stage': 'finalizing', 'title': rec['title'], 'focus': st.get('focus') or None, 'progress': _progress(rec),
            'section_summaries': [{'pages': '%d-%d' % (i['a'], i['b']), 'summary': i['text']} for i in st.get('final_items') or []],
            'instruction': ('Write the comprehensive final summary for the user from these section summaries - organized by the book\'s themes, '
                            'arguments and rules, adding nothing that is not in them. Then call summarize_book action=complete with this progress_key and '
                            'final_summary (your full text) so it is stored permanently.')}


def _resume_payload(module, cfg, rec):
    st = rec['state']
    if rec['status'] == 'complete' or st.get('stage') == 'complete':
        return {'progress_key': _key(rec), 'stage': 'complete', 'final_summary': rec.get('final_summary') or None, 'progress': _progress(rec)}
    if st.get('stage') == 'reading':
        payload = _chunk_payload(module, cfg, rec)
        if payload is not None:
            return payload
        rec['next_page'] = rec['last_page'] + 1
        _begin_merge(rec)
        _rec_save(rec)
    if rec['state'].get('stage') == 'merging':
        return _merge_payload(rec)
    return _final_payload(rec)


def _run_summarize(module, cfg, args):
    action = str(args.get('action') or ('start' if (args.get('book') or args.get('book_id')) else 'resume')).strip().lower()
    with _SUM_LOCK:
        if action == 'start':
            turn = module._Turn(cfg)
            turn.conv_id = None
            conn = module._read_conn(turn)
            try:
                book_id, title, part, err = module._pick_one_book(conn, args, turn)
                if err:
                    return err
                total = module._pages_total(conn, book_id)
            finally:
                conn.close()
            if not total:
                return {'error': 'this book has no pages in the library'}
            first = _safe_int(args.get('from_page'), 1, 1, 10 ** 9)
            last = min(_safe_int(args.get('to_page'), total, 1, 10 ** 9), total)
            if first > total or last < first:
                return {'error': 'this book has pages 1-%d; the requested range is not valid' % total}
            existing = _rec_load(book_id=book_id)
            if existing and not args.get('restart'):
                out = _resume_payload(module, cfg, existing)
                out['status'] = 'resumed_existing'
                out['note'] = 'An unfinished summary of this book already existed and was resumed. Pass restart=true to start over (the old one is kept).'
                return out
            if existing:
                _rec_supersede(existing['id'])
            state = {'stage': 'reading', 'pending': None, 'focus': str(args.get('focus') or '').strip()[:300],
                     'chunk_pages': _safe_int(args.get('chunk_pages'), 10, 1, SUM_MAX_PAGES),
                     'chunk_chars': _safe_int(args.get('chunk_chars'), 60000, 1000, SUM_MAX_CHARS), 'merge': None, 'final_items': None}
            rec = _rec_load(rid=_rec_create(book_id, module._display_title(title, part), first, last, state))
            out = _resume_payload(module, cfg, rec)
            out['status'] = 'started'
            return out

        rec = None
        key = str(args.get('progress_key') or '').strip()
        if key:
            m = re.fullmatch(r'(?:run-)?(\d+)', key)
            rec = _rec_load(rid=int(m.group(1))) if m else None
            if rec is None:
                return {'error': 'unknown progress_key; use get_summary_run to list saved runs'}
        elif action in ('resume', 'status'):
            rec = _rec_load()
            if rec is None:
                return {'error': 'there is no unfinished summary to resume; call action=start with the book'}
        else:
            return {'error': 'progress_key is required for this action'}
        st = rec['state']

        if action == 'status':
            return {'progress_key': _key(rec), 'status': rec['status'], 'progress': _progress(rec)}
        if action == 'resume':
            if rec['status'] == 'superseded':
                return {'error': 'that run was superseded by a newer start of the same book'}
            return _resume_payload(module, cfg, rec)
        if rec['status'] != 'running' and action != 'complete':
            return {'error': 'this summary run is %s' % rec['status']}

        if action == 'set_chunk_limits':
            if st.get('stage') != 'reading':
                return {'error': 'chunk limits only matter while reading pages'}
            st['chunk_pages'] = _safe_int(args.get('chunk_pages'), st.get('chunk_pages', 10), 1, SUM_MAX_PAGES)
            st['chunk_chars'] = _safe_int(args.get('chunk_chars'), st.get('chunk_chars', 60000), 1000, SUM_MAX_CHARS)
            st['pending'] = None                                  # the unsaved chunk is re-cut with the new limits
            _rec_save(rec)
            return _resume_payload(module, cfg, rec)

        if action == 'next_chunk':
            if st.get('stage') != 'reading':
                return _resume_payload(module, cfg, rec)
            return _resume_payload(module, cfg, rec)

        if action == 'save_chunk_summary':
            text = str(args.get('summary') or '').strip()
            if st.get('stage') != 'reading' or not st.get('pending'):
                return {'error': 'there is no pending page chunk to save a summary for; call action=resume to get it'}
            if not text:
                return {'error': 'summary is required'}
            if len(text) > 100000:
                return {'error': 'summary is too long (maximum 100,000 characters)'}
            a, b = st['pending']['from'], st['pending']['to']
            rec['partials'].append({'a': a, 'b': b, 'text': text})
            rec['next_page'] = b + 1
            st['pending'] = None
            if rec['next_page'] > rec['last_page']:
                _begin_merge(rec)
            _rec_save(rec)
            out = _resume_payload(module, cfg, rec)
            out['saved'] = {'pages': '%d-%d' % (a, b)}
            return out

        if action in ('next_merge_batch', 'save_merge_summary'):
            m = st.get('merge')
            if st.get('stage') != 'merging' or not m:
                return {'error': 'there is nothing to merge right now (stage: %s)' % st.get('stage')}
            if action == 'next_merge_batch':
                return _merge_payload(rec)
            text = str(args.get('merge_summary') or '').strip()
            if not m.get('pending'):
                return {'error': 'there is no pending merge batch; call action=next_merge_batch'}
            if not text:
                return {'error': 'merge_summary is required'}
            if len(text) > 100000:
                return {'error': 'merge_summary is too long (maximum 100,000 characters)'}
            lo, hi = m['pending']
            m['out'].append({'a': m['items'][lo]['a'], 'b': m['items'][hi - 1]['b'], 'text': text})
            m['cursor'], m['pending'] = hi, None
            if m['cursor'] >= len(m['items']):
                if len(m['out']) > _merge_batch_size():            # still too many sections: merge them again
                    m['items'], m['out'], m['cursor'] = m['out'], [], 0
                else:
                    st['stage'], st['final_items'], st['merge'] = 'finalizing', m['out'], None
            _rec_save(rec)
            out = _resume_payload(module, cfg, rec)
            out['saved'] = {'merge_summary': True}
            return out

        if action == 'final_material':
            if st.get('stage') != 'finalizing':
                return {'error': 'the book is not ready for its final summary yet (stage: %s)' % st.get('stage')}
            return _final_payload(rec)

        if action == 'complete':
            if st.get('stage') not in ('finalizing', 'complete'):
                return {'error': 'the summary is not finished yet (stage: %s); keep going with action=resume' % st.get('stage')}
            final = str(args.get('final_summary') or '').strip()
            if len(final) > 200000:
                return {'error': 'final_summary is too long (maximum 200,000 characters)'}
            st['stage'], rec['status'] = 'complete', 'complete'
            if final:
                rec['final_summary'] = final
            _rec_save(rec)
            return {'progress_key': _key(rec), 'completed': True, 'stored_in': 'mcp_tool.db', 'progress': _progress(rec)}
        return {'error': 'unknown summarize_book action'}


# ──────────────────────────────────────────────────────────────────────────
# Tool registry
# ──────────────────────────────────────────────────────────────────────────
_RO_ANN = {'readOnlyHint': True, 'destructiveHint': False, 'idempotentHint': True, 'openWorldHint': False}
_OPEN_TOOLS = ('search_library_semantic', 'search_dorar', 'read_dorar_hadith', 'read_dorar_sharh')

_EXTRA_SCHEMAS = [
    {'name': 'find_books',
     'description': 'Look up books of the library by (part of) their title or author, IN ARABIC. Returns matching works with their book_ids '
                    'and volume parts. Use it to resolve an ambiguous or multi-volume book before reading or summarizing it. '
                    'When scanned PDF documents are enabled they are listed too (marked scanned=true).',
     'inputSchema': {'type': 'object', 'properties': {
         'name': {'type': 'string', 'description': 'The book title (or author) IN ARABIC.'},
         'max_results': {'type': 'integer', 'description': 'How many works to return (default as in the app; no fixed maximum).'}},
         'required': ['name']}, 'annotations': dict(_RO_ANN)},
    {'name': 'summarize_book',
     'description': 'Summarize a whole book / volume (or a page range) of the library, resumably (scanned PDF documents too, when enabled: their pages are PDF pages and the text is OCR). YOU write the summaries; the server only reads '
                    'the pages and stores the cursor and your summaries in mcp_tool.db (no other AI is involved). Loop: action=start (book title IN '
                    'ARABIC, or book_id) returns the first chunk of pages -> summarize them -> action=save_chunk_summary (progress_key + summary) '
                    'returns the NEXT chunk automatically -> repeat until the reply shows stage "merging" -> action=save_merge_summary '
                    '(merge_summary) for each batch it returns -> when stage is "finalizing" write the comprehensive summary for the user -> '
                    'action=complete with final_summary. After any interruption call action=resume (optionally with progress_key; with none it '
                    'resumes the latest unfinished run): the unsaved chunk is simply sent again. Other actions: status, set_chunk_limits.',
     'inputSchema': {'type': 'object', 'properties': {
         'action': {'type': 'string', 'enum': ['start', 'resume', 'status', 'save_chunk_summary', 'save_merge_summary', 'complete', 'set_chunk_limits',
                                               'next_chunk', 'next_merge_batch', 'final_material'], 'description': 'Workflow step (default: start if a book is given, else resume).'},
         'book': {'type': 'string', 'description': 'start: the title of ONE book, IN ARABIC as it appears in the library.'},
         'book_id': {'type': 'integer', 'description': 'start: a specific volume (from find_books or an earlier error).'},
         'from_page': {'type': 'integer', 'description': 'start: first page (default 1).'},
         'to_page': {'type': 'integer', 'description': 'start: last page (default end of the volume).'},
         'focus': {'type': 'string', 'description': 'start: what to emphasize.'},
         'chunk_pages': {'type': 'integer', 'description': 'Pages per chunk (default 10, max 50).'},
         'chunk_chars': {'type': 'integer', 'description': 'Max characters per chunk (default 60000, max 500000).'},
         'restart': {'type': 'boolean', 'description': 'start: begin again even if an unfinished run of this book exists (the old one is kept).'},
         'progress_key': {'type': 'string', 'description': 'Returned by start; needed by every action except start/resume/status.'},
         'summary': {'type': 'string', 'description': 'save_chunk_summary: your summary of the chunk just returned.'},
         'merge_summary': {'type': 'string', 'description': 'save_merge_summary: your merge of the batch just returned.'},
         'final_summary': {'type': 'string', 'description': 'complete: your final comprehensive summary (stored permanently).'}},
         'required': []},
     'annotations': {'readOnlyHint': False, 'destructiveHint': False, 'idempotentHint': False, 'openWorldHint': False}},
    {'name': 'get_summary_run',
     'description': 'Read summarize_book progress and results stored in mcp_tool.db. With no arguments: list all runs. With run_id (or book_id): '
                    'return that run, including its final summary once complete; set include_partials=true for every partial summary.',
     'inputSchema': {'type': 'object', 'properties': {
         'run_id': {'type': 'integer'}, 'book_id': {'type': 'integer'},
         'include_partials': {'type': 'boolean'}, 'limit': {'type': 'integer', 'description': 'Runs to list (default 50).'}}},
     'annotations': dict(_RO_ANN)},
    {'name': 'get_mcp_history',
     'description': 'Search the permanent archive of earlier MCP tool calls (names, timestamps, arguments). Use read_mcp_history_entry for a full saved result. Reads only mcp_tool.db.',
     'inputSchema': {'type': 'object', 'properties': {
         'tool_name': {'type': 'string', 'description': 'Optional exact tool name.'},
         'contains': {'type': 'string', 'description': 'Optional text to find in saved arguments or results.'},
         'since': {'type': 'string', 'description': 'Optional lower bound (ISO 8601).'},
         'until': {'type': 'string', 'description': 'Optional upper bound (ISO 8601).'},
         'limit': {'type': 'integer', 'description': 'Records to return (default 20).'},
         'offset': {'type': 'integer', 'description': 'Records to skip.'}}},
     'annotations': dict(_RO_ANN)},
    {'name': 'read_mcp_history_entry',
     'description': 'Retrieve the full arguments and saved result of an earlier MCP tool call by call_id. Reads only mcp_tool.db.',
     'inputSchema': {'type': 'object', 'properties': {'call_id': {'type': 'integer'}}, 'required': ['call_id']},
     'annotations': dict(_RO_ANN)},
]


def _fix_descriptions(node, semantic):
    """The app's schemas print their own maxima; with them lifted say so instead of printing a huge number."""
    if isinstance(node, dict):
        for k, v in node.items():
            if k == 'description' and isinstance(v, str):
                cap = ('max %d' % SEMANTIC_K_MAX) if semantic else 'no fixed maximum'
                v = re.sub(r'\(default (\d+), max \d{6,}\)', lambda m: '(default %s; %s)' % (m.group(1), cap), v)
                v = re.sub(r'\(default \d{6,}\)', '(default: no limit, the whole text)', v)
                v = re.sub(r'at most \d{6,} ', 'any number of ', v)
                node[k] = re.sub(r'\b\d{6,}\b', 'no fixed limit', v)
            else:
                _fix_descriptions(v, semantic)
    elif isinstance(node, list):
        for v in node:
            _fix_descriptions(v, semantic)


def _tool_definitions():
    module = _load_runtime()
    cfg = _runtime_config(module)
    out = []
    for d in module._declarations(cfg):
        name = d.get('name')
        if name in WEB_TOOLS or name == 'summarize_book' or name not in module._TOOLS:
            continue
        if name == 'search_library_semantic' and not (cfg.get('embed_key') and _VEC_OK):
            continue
        schema = json.loads(json.dumps(d.get('parameters') or {'type': 'object', 'properties': {}}))
        _fix_descriptions(schema, name == 'search_library_semantic')
        ann = dict(_RO_ANN)
        ann['openWorldHint'] = name in _OPEN_TOOLS
        out.append({'name': name, 'description': d.get('description', '') + ' (Original application data is read-only.)',
                    'inputSchema': schema, 'annotations': ann})
    have = set(t['name'] for t in out)
    for extra in _EXTRA_SCHEMAS:
        if extra['name'] == 'find_books' and 'find_books' in have:
            continue
        out.append(json.loads(json.dumps(extra)))
    return out


def _strip_ui_tags(obj):
    if isinstance(obj, dict):
        return dict((k, _strip_ui_tags(v)) for k, v in obj.items() if k != 'cite_tag')
    if isinstance(obj, list):
        return [_strip_ui_tags(v) for v in obj]
    return obj


def _execute(name, arguments):
    """-> (result, is_error, archive_result)"""
    if name == 'get_mcp_history':
        r = _history_search(arguments)
        return r, bool(r.get('error')), False
    if name == 'read_mcp_history_entry':
        r = _history_read(arguments)
        return r, bool(r.get('error')), False
    if name == 'get_summary_run':
        r = _summary_run_info(arguments)
        return r, bool(r.get('error')), True
    module = _load_runtime()
    available = set(t['name'] for t in _tool_definitions())
    if name not in available:
        return {'error': 'unknown or unavailable tool: ' + str(name)}, True, True
    cfg = _runtime_config(module)
    try:
        if name == 'summarize_book':
            result = _run_summarize(module, cfg, dict(arguments))
        else:
            args = dict(arguments)
            if name == 'search_library_semantic' and args.get('max_results') is not None:
                args['max_results'] = _safe_int(args['max_results'], cfg['per_search'], 1, SEMANTIC_K_MAX)
            turn = module._Turn(cfg)
            turn.conv_id = None
            result = module._TOOLS[name](args, turn)
        if result is None:
            result = {'result': None}
        result = _strip_ui_tags(result)
        return result, isinstance(result, dict) and bool(result.get('error')), True
    except Exception as exc:
        try:
            safe = module._scrub(str(exc), cfg.get('keys', []))
        except Exception:
            safe = type(exc).__name__
        return {'error': 'tool failed: ' + safe[:500]}, True, True


# ──────────────────────────────────────────────────────────────────────────
# MCP endpoint (JSON-RPC over Streamable HTTP, JSON responses)
# ──────────────────────────────────────────────────────────────────────────
INSTRUCTIONS = ('Read-only access to the owner\'s local library (books and, when enabled, scanned PDF documents whose text comes from OCR), mailbox, dictionaries, Quran and Hadith data. '
                'Original application data cannot be modified. Tool calls and their results are archived in mcp_tool.db. '
                'There is no general web search here; use your own. summarize_book is a workflow YOU perform: the server hands you '
                'page chunks and stores your summaries so the job can be resumed.')


def _rpc_error(rid, code, message, status=200):
    return _json({'jsonrpc': '2.0', 'id': rid, 'error': {'code': code, 'message': message}}, status)


def _unauthorized():
    base = _base_url()
    return _json({'error': 'Unauthorized'}, 401,
                 {'WWW-Authenticate': 'Bearer resource_metadata="%s/.well-known/oauth-protected-resource"' % base})


@MCP_APP.route('/mcp', methods=['POST', 'GET', 'OPTIONS'])
@MCP_APP.route('/mcp/', methods=['POST', 'GET', 'OPTIONS'])
@MCP_APP.route('/mcp/<path_secret>', methods=['POST', 'GET', 'OPTIONS'])
def mcp_endpoint(path_secret=None):
    if request.method == 'OPTIONS':
        return _cors(Response(status=204))
    origin = request.headers.get('Origin')
    if origin and origin.rstrip('/') not in ('https://claude.ai', 'https://www.claude.ai', 'https://app.claude.ai',
                                             'https://claude.com', 'https://www.claude.com'):
        return _json({'error': 'Forbidden origin'}, 403)
    if path_secret is not None:
        _throttle()
    if not _authorized(path_secret):
        if path_secret is not None:
            _note_failure()
        return _unauthorized()
    if request.method == 'GET':
        return _json({'error': 'This MCP endpoint accepts POST requests only.'}, 405, {'Allow': 'POST'})

    message = request.get_json(silent=True)
    if not isinstance(message, dict):
        return _rpc_error(None, -32600, 'Expected one JSON-RPC object', 400)
    rid, method = message.get('id'), message.get('method')
    if 'method' not in message:                              # a client's reply to a server request
        return Response('', 202)
    if message.get('jsonrpc') != '2.0' or not isinstance(method, str):
        return _rpc_error(rid, -32600, 'Invalid Request', 400)
    if 'id' not in message:                                  # notification
        return Response('', 202)
    params = message.get('params') or {}
    if not isinstance(params, dict):
        return _rpc_error(rid, -32602, 'Invalid params', 400)

    header_v = request.headers.get('MCP-Protocol-Version')
    meta = params.get('_meta') if isinstance(params.get('_meta'), dict) else {}
    meta_v = meta.get(META_VERSION_KEY)
    modern = (header_v == MODERN_VERSION) or (meta_v == MODERN_VERSION)

    if modern:
        # 2026-07-28: stateless; every request carries its version in a header AND in _meta.
        if header_v != meta_v:
            return _rpc_error(rid, -32020, 'HeaderMismatch: MCP-Protocol-Version header and _meta protocol version differ', 400)
        if request.headers.get('Mcp-Method') != method:
            return _rpc_error(rid, -32020, 'HeaderMismatch: Mcp-Method', 400)
        if method == 'tools/call' and request.headers.get('Mcp-Name') != params.get('name'):
            return _rpc_error(rid, -32020, 'HeaderMismatch: Mcp-Name', 400)
    else:
        # Legacy (2025-*): the version header is NOT sent on initialize and may be absent on old clients.
        if header_v and header_v not in SUPPORTED_VERSIONS:
            return _rpc_error(rid, -32600, 'Unsupported MCP-Protocol-Version', 400)

    def ok(result, cacheable=False):
        if modern:
            result = dict(result)
            result['resultType'] = 'complete'
            if cacheable:
                result.update({'ttlMs': 0, 'cacheScope': 'private'})
        return _json({'jsonrpc': '2.0', 'id': rid, 'result': result})

    caps = {'tools': {'listChanged': False}}
    info = {'name': SERVER_NAME, 'version': SERVER_VERSION}

    if method == 'server/discover':
        if not modern:
            return _rpc_error(rid, -32602, 'server/discover requires %s request metadata' % MODERN_VERSION, 400)
        return ok({'supportedVersions': [MODERN_VERSION], 'capabilities': caps, 'instructions': INSTRUCTIONS,
                   '_meta': {'io.modelcontextprotocol/serverInfo': info}}, cacheable=True)

    if method == 'initialize':
        requested = params.get('protocolVersion')
        negotiated = requested if requested in LEGACY_VERSIONS else LEGACY_VERSIONS[0]
        return _json({'jsonrpc': '2.0', 'id': rid, 'result': {
            'protocolVersion': negotiated, 'capabilities': caps, 'serverInfo': info, 'instructions': INSTRUCTIONS}})

    if method == 'ping':
        return _json({'jsonrpc': '2.0', 'id': rid, 'result': {}})

    if method == 'tools/list':
        try:
            tools = _tool_definitions()
        except Exception as exc:
            print('[MCP] tools/list failed: %s: %s' % (type(exc).__name__, exc))
            return _rpc_error(rid, -32603, 'Tool registry could not be loaded', 500)
        return ok({'tools': tools}, cacheable=True)

    if method == 'tools/call':
        name, arguments = params.get('name'), params.get('arguments') or {}
        if not isinstance(name, str) or not isinstance(arguments, dict):
            return _rpc_error(rid, -32602, 'tools/call requires a tool name and object arguments', 400)
        started = time.time()
        row_id = None
        try:
            row_id = _record_start(name, arguments)
        except Exception as exc:
            print('[MCP] WARNING: could not write to mcp_tool.db (%s)' % type(exc).__name__)
        result, is_error, archive = _execute(name, arguments)
        ms = int((time.time() - started) * 1000)
        if row_id is not None:
            try:
                _record_finish(row_id, result, is_error, ms, archive, name)
                if isinstance(result, dict):
                    result = dict(result)
                    result['_mcp_archive_id'] = row_id
            except Exception as exc:
                print('[MCP] WARNING: result could not be archived (%s)' % type(exc).__name__)
        print('[MCP] %s %s %dms' % (name, 'ERROR' if is_error else 'ok', ms))
        return ok({'content': [{'type': 'text', 'text': json.dumps(result, ensure_ascii=False, indent=2, default=str)}],
                   'isError': bool(is_error)})

    if method.startswith('notifications/'):
        return Response('', 202)
    return _rpc_error(rid, -32601, 'Method not found', 404 if modern else 200)


@MCP_APP.route('/health', methods=['GET'])
def health_check():
    return _json({'status': 'ok', 'service': SERVER_NAME})


@MCP_APP.route('/', methods=['GET'])
def index():
    return Response('Library MCP server is running.', mimetype='text/plain')


def run_mcp_server(host=MCP_HOST, port=MCP_PORT):
    logging.getLogger('werkzeug').setLevel(logging.ERROR)       # request lines would print the /mcp/<secret> URL
    token = _access_token()
    conn = _open_mcp_db()
    conn.close()
    _mark_interrupted()
    try:
        server = make_server(host, int(port), MCP_APP, threaded=True)
    except OSError as exc:
        raise RuntimeError('cannot bind {0}:{1}: {2}'.format(host, port, exc))
    print('[MCP] Standalone read-only connector is running.')
    print('[MCP] Listener : http://{0}:{1}/mcp   (health: /health)'.format(host, port))
    print('[MCP] Archive  : {0}'.format(MCP_DB_PATH))
    print('[MCP] Token    : stored in mcp_token.txt (used as the OAuth approval passcode / Bearer token)')
    print('[MCP] Secret-URL fallback path: /mcp/<token>')
    print('[MCP] This process does not import or launch app.py.')
    if host != '127.0.0.1':
        print('[MCP] WARNING: listening on {0}; the intended setting is 127.0.0.1'.format(host))
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print('\n[MCP] Stopping.')
    finally:
        server.server_close()


if __name__ == '__main__':
    run_mcp_server()
