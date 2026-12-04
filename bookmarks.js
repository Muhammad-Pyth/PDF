/* ── Bookmarks (المحفوظات) ──
   App-wide pins, backed by bookmarks_bp.py / bookmarks.db.

   How it works
   - Right-click a spot in the reader -> "أضف إلى المحفوظات" pins the LINE under the
     cursor: the paragraph/heading between two <br>s (slides are Shamela-style,
     not <p> blocks). A solid pin marker then stays at that line's edge. Right-click it (or click the marker) for note /
     unpin. Shift+right-click always gives the browser's own menu.
   - The rail button (SVG only, tooltip "المحفوظات") opens the list panel;
     clicking a row opens the book and brings the pinned line to the TOP
     of the reader, with a short highlight.
   - Markers are re-applied by a MutationObserver whenever #book-content is
     rebuilt (tab switch, tashkeel toggle, chunked rendering).

   Sections ("kinds")
   Everything is provider-based. 'book' is built in below. Another section
   (Quran, Hadith, ...) plugs in with:

     Bookmarks.registerProvider('quran', {
         label:    'القرآن',                     // shown in the panel filter
         locate:   function (target, evt) {...}, // -> null, or
                   // { kind, el, ref_key, ref:{...}, title, label, snippet }
         decorate: function () {...},            // (re)apply markers; use
                   // Bookmarks.makeMarker(bm) + Bookmarks.all()
         open:     function (bm) {...}           // navigate to bm.ref
     });

   Icons are inline SVG only (no emoji), so they render on any machine. */

(function () {
    'use strict';

    var API = '/api/bookmarks';
    var TASHKEEL = /[\u064B-\u065F\u0670]/g;

    var ICON_RAIL =
        '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" ' +
        'stroke-width="2" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true">' +
        '<path d="M6 3h12v18l-6-4.5L6 21z"/></svg>';

    /* Push pin, tilted toward the RTL text and raised so the needle tip
       lands on the vertical center of the line (head sits above it). */
    var ICON_PIN =
        '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" style="overflow:visible">' +
        '<g transform="translate(0 -7) rotate(35 12 12)">' +
        '<path d="M8 3h8l-1.2 6.2L18 12.5V15H6v-2.5l3.2-3.3z" fill="currentColor"/>' +
        '<path d="M12 15v6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>' +
        '</g></svg>';

    var store = [];        // every bookmark, newest first
    var byKey = {};        // ref_key -> bookmark
    var providers = {};    // kind -> provider
    var overlayEl = null, listEl = null, searchEl = null, filterRowEl = null, filterSel = null;
    var menuEl = null, popEl = null, toastTimer = null;

    // ───────────── helpers ─────────────

    function http(method, url, body) {
        var opt = { method: method, headers: {} };
        if (body !== undefined) {
            opt.headers['Content-Type'] = 'application/json';
            opt.body = JSON.stringify(body);
        }
        return fetch(url, opt).then(function (r) {
            return r.json().then(function (j) {
                if (!r.ok) throw new Error((j && j.error) || String(r.status));
                return j;
            });
        });
    }

    function mk(tag, cls, text) {
        var e = document.createElement(tag);
        if (cls) e.className = cls;
        if (text !== undefined) e.textContent = text;
        return e;
    }

    function cleanText(node) {
        return (node.textContent || '').replace(TASHKEEL, '').replace(/\s+/g, ' ').trim();
    }

    function toast(msg) {
        var t = mk('div', 'bk-toast', msg);
        document.body.appendChild(t);
        clearTimeout(toastTimer);
        toastTimer = setTimeout(function () {
            if (t.parentNode) t.parentNode.removeChild(t);
        }, 2500);
    }

    function curBookId() {
        return (typeof currentBookId !== 'undefined') ? currentBookId : null;
    }

    function bookTitleOf(bookId) {
        if (typeof books !== 'undefined' && books && books.length) {
            for (var i = 0; i < books.length; i++) {
                if (String(books[i].id) === String(bookId)) return books[i].title || '';
            }
        }
        return '';
    }

    function reindex() {
        byKey = {};
        for (var i = 0; i < store.length; i++) byKey[store[i].ref_key] = store[i];
    }

    function findById(id) {
        for (var i = 0; i < store.length; i++) {
            if (String(store[i].id) === String(id)) return store[i];
        }
        return null;
    }

    // ───────────── markers ─────────────
    // A marker is an empty inline anchor placed exactly at the start of the
    // pinned line, holding an absolutely-positioned SVG icon that sits in the
    // page's side padding. Being empty it never moves the text.

    function makeMarker(bm) {
        var m = mk('span', 'bk-pin');
        m.setAttribute('data-bk-id', bm.id);
        m.setAttribute('contenteditable', 'false');
        var icon = mk('span', 'bk-pin-icon');
        icon.setAttribute('title', bm.note ? bm.note : 'مثبّت');
        icon.innerHTML = ICON_PIN;
        m.appendChild(icon);
        return m;
    }

    function markerFor(id) {
        return document.querySelector('.bk-pin[data-bk-id="' + id + '"]');
    }

    // ───────────── built-in provider: book pages ─────────────
    // Slides are Shamela-style: text runs separated by <br> (not <p> blocks).
    // The pin unit is therefore a LINE: the run of content between two
    // boundaries, where a boundary is a <br>/<hr> or the start/end of a
    // block-level element. The marker goes right before the first node of
    // the line, so no text node is ever split.

    var BLOCK_TAGS = { P: 1, DIV: 1, H1: 1, H2: 1, H3: 1, H4: 1, H5: 1, H6: 1, LI: 1, UL: 1, OL: 1,
                       BLOCKQUOTE: 1, TABLE: 1, TR: 1, TD: 1, TH: 1, PRE: 1, SECTION: 1, FIGURE: 1 };
    var BREAK_TAGS = { BR: 1, HR: 1 };
    var SKIP_TAGS = { SCRIPT: 1, STYLE: 1 };

    function cleanStr(s) {
        return String(s || '').replace(TASHKEEL, '').replace(/\s+/g, ' ').trim();
    }

    // -> [{parent, refNode, last, text}] in document order; empty lines skipped.
    function collectLines(root) {
        var lines = [], cur = null;
        function begin(parent, refNode) { cur = { parent: parent, refNode: refNode, last: null, text: '' }; }
        function end() {
            if (cur && cleanStr(cur.text)) lines.push(cur);
            cur = null;
        }
        function walk(node) {
            var kids = node.childNodes;
            for (var i = 0; i < kids.length; i++) {
                var k = kids[i];
                if (k.nodeType === 3) {
                    if (!cur) begin(node, k);
                    cur.text += k.nodeValue;
                    cur.last = k;
                } else if (k.nodeType === 1) {
                    var tag = k.tagName;
                    if (SKIP_TAGS[tag] || k.classList.contains('bk-pin')) continue;
                    if (BREAK_TAGS[tag]) {
                        end();
                    } else if (BLOCK_TAGS[tag]) {
                        end(); walk(k); end();
                    } else {
                        if (!cur) begin(node, k);
                        walk(k);
                    }
                }
            }
        }
        walk(root);
        end();
        return lines;
    }

    // Index first; if the text there no longer matches, fall back to the line
    // that starts with the saved text. Refs without line_index (older pins)
    // can only be found by text.
    function resolveLine(lines, ref) {
        var anchor = ref.text || '', i;
        var c = (typeof ref.line_index === 'number') ? lines[ref.line_index] : null;
        if (c && (!anchor || cleanStr(c.text).indexOf(anchor) === 0)) return c;
        if (anchor) {
            for (i = 0; i < lines.length; i++) {
                if (cleanStr(lines[i].text).indexOf(anchor) === 0) return lines[i];
            }
        }
        return c || null;
    }

    function childIndex(parent, node) {
        return Array.prototype.indexOf.call(parent.childNodes, node);
    }

    function caretFromPoint(x, y) {
        if (document.caretRangeFromPoint) {
            var r = document.caretRangeFromPoint(x, y);
            if (r) return r;
        }
        if (document.caretPositionFromPoint) {
            var p = document.caretPositionFromPoint(x, y);
            if (p) {
                var rr = document.createRange();
                rr.setStart(p.offsetNode, p.offset);
                rr.collapse(true);
                return rr;
            }
        }
        return null;
    }

    // Last line whose start is at or before the caret.
    function lineIndexAt(lines, caret) {
        var best = 0;
        if (!caret) return best;
        for (var i = 0; i < lines.length; i++) {
            var idx = childIndex(lines[i].parent, lines[i].refNode);
            var cmp;
            try { cmp = caret.comparePoint(lines[i].parent, idx); } catch (e) { cmp = 1; }
            if (cmp <= 0) best = i; else break;
        }
        return best;
    }

    // Printed page number, from the slide's own <span class="PageNumber">(ص: N)</span>.
    function printedPage(slideEl) {
        var pn = slideEl.querySelector('.PageNumber');
        var m = pn ? /[0-9\u0660-\u0669\u06F0-\u06F9]+/.exec(pn.textContent || '') : null;
        return m ? m[0] : '';
    }

    function pageLabel(page, slideNo) {
        return page ? 'ص: ' + page : 'صفحة ' + slideNo;
    }

    function slideElOf(slideNumber) {
        var bc = document.getElementById('book-content');
        return bc ? bc.querySelector('.slide-page[data-slide-number="' + slideNumber + '"]') : null;
    }

    function bookLocate(target, evt) {
        if (!target || !target.closest) return null;
        var slideEl = target.closest('#book-content .slide-page');
        if (!slideEl) return null;
        var bookId = curBookId();
        var slideNo = parseInt(slideEl.getAttribute('data-slide-number'), 10);
        if (!bookId || isNaN(slideNo)) return null;

        // right-click on an existing pin marker -> that bookmark
        var mEl = target.closest('.bk-pin');
        if (mEl) {
            var ex = findById(mEl.getAttribute('data-bk-id'));
            if (ex) return { kind: 'book', el: mEl, ref_key: ex.ref_key, ref: ex.ref, title: ex.title, label: ex.label, snippet: ex.snippet };
        }

        var lines = collectLines(slideEl);
        if (!lines.length) return null;
        var idx = lineIndexAt(lines, caretFromPoint(evt.clientX, evt.clientY));
        var text = cleanStr(lines[idx].text);
        var page = printedPage(slideEl);
        return {
            kind: 'book',
            el: slideEl,
            point: { x: evt.clientX, y: evt.clientY },
            ref_key: 'book:' + bookId + ':' + slideNo + ':' + idx,
            ref: { book_id: bookId, slide_number: slideNo, line_index: idx, text: text.slice(0, 80), page: page },
            title: bookTitleOf(bookId),
            label: pageLabel(page, slideNo),
            snippet: text.slice(0, 160)
        };
    }

    function bookDecorate() {
        var bc = document.getElementById('book-content');
        if (!bc) return;
        var bid = curBookId(), wanted = [], i, j;
        for (i = 0; i < store.length; i++) {
            var b = store[i];
            if (b.kind === 'book' && b.ref && bid != null && String(b.ref.book_id) === String(bid)) wanted.push(b);
        }
        // drop markers whose bookmark is gone (or belongs to another book)
        var marks = bc.querySelectorAll('.bk-pin');
        for (i = 0; i < marks.length; i++) {
            var id = marks[i].getAttribute('data-bk-id'), keep = false;
            for (j = 0; j < wanted.length; j++) {
                if (String(wanted[j].id) === String(id)) { keep = true; break; }
            }
            if (!keep && marks[i].parentNode) marks[i].parentNode.removeChild(marks[i]);
        }
        // add the missing ones (slides not rendered yet are picked up on the
        // next pass, when the observer sees them arrive)
        var cache = {};
        for (i = 0; i < wanted.length; i++) {
            var bm = wanted[i];
            var slideEl = slideElOf(bm.ref.slide_number);
            if (!slideEl) continue;
            var have = slideEl.querySelector('.bk-pin[data-bk-id="' + bm.id + '"]');
            if (have) { have.firstChild.setAttribute('title', bm.note ? bm.note : 'مثبّت'); continue; }
            var lines = cache[bm.ref.slide_number] || (cache[bm.ref.slide_number] = collectLines(slideEl));
            var line = resolveLine(lines, bm.ref);
            if (!line) continue;
            line.parent.insertBefore(makeMarker(bm), line.refNode);
        }
    }

    // Flash the pinned line: pulse the icon and, where the browser supports
    // the CSS Custom Highlight API, tint the line's text for 2 seconds.
    function flashLine(bm, marker) {
        marker.classList.remove('bk-flash');
        void marker.offsetWidth;
        marker.classList.add('bk-flash');
        setTimeout(function () { marker.classList.remove('bk-flash'); }, 2100);
        try {
            var slideEl = slideElOf(bm.ref.slide_number);
            if (!slideEl || !window.Highlight || !window.CSS || !CSS.highlights) return;
            var line = resolveLine(collectLines(slideEl), bm.ref);
            if (!line || !line.last) return;
            var r = document.createRange();
            r.setStartBefore(line.refNode);
            r.setEnd(line.last, line.last.nodeValue.length);
            CSS.highlights.set('bk-flash', new Highlight(r));
            setTimeout(function () { CSS.highlights.delete('bk-flash'); }, 2000);
        } catch (e) { /* highlight is cosmetic only */ }
    }

    // Brings the pinned line to the top of the reader. The app's own
    // open-at-page scroll (animated) may still be running or may re-scroll
    // after a late render, so this keeps correcting for a few seconds, and
    // stops the moment the user scrolls / clicks / types.
    function chaseLine(bm) {
        var ref = bm.ref || {};
        var start = Date.now(), stop = false, flashed = false, stable = 0;
        var evs = ['wheel', 'mousedown', 'keydown'];
        function onUser() { stop = true; }
        function cleanup() {
            for (var i = 0; i < evs.length; i++) document.removeEventListener(evs[i], onUser, true);
        }
        for (var i = 0; i < evs.length; i++) document.addEventListener(evs[i], onUser, true);

        (function step() {
            if (stop || Date.now() - start > 4000) { cleanup(); return; }
            var rd = document.getElementById('reader');
            var m = null;
            if (String(curBookId()) === String(ref.book_id)) {
                m = markerFor(bm.id);
                if (!m) { bookDecorate(); m = markerFor(bm.id); }
            }
            if (m && rd) {
                var top = m.getBoundingClientRect().top - rd.getBoundingClientRect().top;
                if (Math.abs(top) > 3) {
                    stable = 0;
                    m.scrollIntoView({ block: 'start', behavior: 'instant' });
                } else {
                    stable++;
                    if (!flashed) { flashed = true; flashLine(bm, m); }
                    if (stable >= 8 && Date.now() - start > 1200) { cleanup(); return; }
                }
            }
            setTimeout(step, 120);
        })();
    }

    function bookOpen(bm) {
        var r = bm.ref || {};
        if (bookResolve(bm).gone) { toast('هذا الكتاب لم يعد موجودًا في المكتبة'); return; }
        if (typeof openBook !== 'function') { toast('تعذر فتح الكتاب'); return; }
        openBook(r.book_id, { type: 'slide', value: r.slide_number });
        chaseLine(bm);
    }

    // ───────────── built-in provider: scanned documents (PDF pages) ─────────────
    // A pin is a PDF page of a scanned document (identity = reserved id + PDF page). The printed page is kept
    // only as a display field. Uses app.js helpers (getScannedTab, ocrPageInfo, ocrFindDoc, ...) when present.

    function scannedTabNow() { return (typeof getScannedTab === 'function') ? getScannedTab() : null; }

    // Older bookmarks stored the label with the Latin word "PDF": shown as بي دي إف (digits are converted by digits.js).
    function showLabel(l) { return String(l || '').replace(/PDF\s*(\d+)/g, '\u0628\u064A \u062F\u064A \u0625\u0641 $1'); }

    function scannedLabel(docId, pdfPage) {
        var info = (typeof ocrPageInfo === 'function') ? ocrPageInfo(docId, pdfPage) : null;
        if (info && info.printed != null && !info.suspect) return 'ص ' + info.printed + ' (بي دي إف ' + pdfPage + ')';
        return 'بي دي إف ' + pdfPage;
    }

    function scannedHeading(docId, pdfPage) {
        if (typeof ocrStructureFor !== 'function' || typeof ocrCurrentTocEntry !== 'function') return '';
        var s = ocrStructureFor(docId);
        var e = s ? ocrCurrentTocEntry(s.toc, pdfPage) : null;
        return e ? cleanStr(e.text) : '';
    }

    function scannedLocate(target, evt) {
        if (!target || !target.closest || !target.closest('#scanned-viewer')) return null;
        var tab = scannedTabNow();
        if (!tab) return null;
        var mEl = target.closest('.bk-pin');
        if (mEl) {
            var ex = findById(mEl.getAttribute('data-bk-id'));
            if (ex && ex.kind === 'scanned') return { kind: 'scanned', el: mEl, ref_key: ex.ref_key, ref: ex.ref, title: ex.title, label: ex.label, snippet: ex.snippet };
        }
        var ph = target.closest('.pdf-page-placeholder');
        var page = ph ? parseInt(ph.getAttribute('data-page-num'), 10) : NaN;
        if (isNaN(page)) return null;
        var docId = tab.bookId;
        var info = (typeof ocrPageInfo === 'function') ? ocrPageInfo(docId, page) : null;
        var res = (typeof resolveDocInfo === 'function') ? resolveDocInfo(docId) : null;
        // Where on the page the click landed, as a 0..1 fraction of the page height (null = unknown).
        var yFrac = null;
        try {
            var rc = ph.getBoundingClientRect();
            if (rc.height > 0) yFrac = Math.round(Math.min(1, Math.max(0, (evt.clientY - rc.top) / rc.height)) * 1000) / 1000;
        } catch (e) { yFrac = null; }
        return {
            kind: 'scanned',
            el: ph,
            point: { x: evt.clientX, y: evt.clientY },
            ref_key: 'scanned:' + docId + ':' + page,
            ref: { book_id: docId, pdf_page: page,
                   printed_page: (info && info.printed != null) ? info.printed : null,
                   printed_suspect: !!(info && info.suspect), y: yFrac },
            title: (res && res.title) || tab.title || '',
            label: scannedLabel(docId, page),
            snippet: scannedHeading(docId, page)
        };
    }

    // Pin height inside its page: the saved click height (ref.y, 0..1); old bookmarks without it stay at the top.
    function scannedPlacePin(m, bm) {
        var y = (bm && bm.ref) ? parseFloat(bm.ref.y) : NaN;
        if (isNaN(y)) { m.style.top = ''; return; }
        y = Math.min(1, Math.max(0, y));
        m.style.top = 'max(4px, min(calc(' + (y * 100).toFixed(2) + '% - 12px), calc(100% - 34px)))';
    }

    // Scroll so the pin is in view; repeated once shortly after unless the person has already scrolled or clicked,
    // because the open-at-page scroll may still be running.
    function scannedScrollTo(m) {
        var moved = false, evs = ['wheel', 'touchstart', 'keydown', 'mousedown'];
        function stop() { moved = true; }
        evs.forEach(function (n) { window.addEventListener(n, stop, { passive: true }); });
        m.scrollIntoView({ block: 'center', behavior: 'instant' });
        setTimeout(function () {
            evs.forEach(function (n) { window.removeEventListener(n, stop); });
            if (!moved && m.isConnected) m.scrollIntoView({ block: 'center', behavior: 'instant' });
        }, 700);
    }

    function scannedDecorate() {
        var content = document.getElementById('scanned-viewer-content');
        if (!content) return;
        var tab = scannedTabNow(), wanted = {}, i;
        if (tab) {
            for (i = 0; i < store.length; i++) {
                var b = store[i];
                if (b.kind === 'scanned' && b.ref && String(b.ref.book_id) === String(tab.bookId)) wanted[b.ref.pdf_page] = b;
            }
        }
        var marks = content.querySelectorAll('.bk-pin');
        for (i = 0; i < marks.length; i++) {
            var ph = marks[i].parentNode;
            var pg = ph && ph.getAttribute ? parseInt(ph.getAttribute('data-page-num'), 10) : NaN;
            var bm = wanted[pg];
            if (!bm || String(bm.id) !== marks[i].getAttribute('data-bk-id')) marks[i].parentNode.removeChild(marks[i]);
        }
        for (var key in wanted) {
            if (!wanted.hasOwnProperty(key)) continue;
            var holder = content.querySelector('.pdf-page-placeholder[data-page-num="' + key + '"]');
            if (!holder) continue;
            var have = holder.querySelector('.bk-pin');
            if (have) scannedPlacePin(have, wanted[key]);
            if (have) { have.firstChild.setAttribute('title', wanted[key].note ? wanted[key].note : 'مثبّت'); continue; }
            var m = makeMarker(wanted[key]);
            m.className += ' bk-pin-scanned';
            scannedPlacePin(m, wanted[key]);
            holder.appendChild(m);
        }
    }

    function scannedOpen(bm) {
        var r = bm.ref || {};
        var id = parseInt(r.book_id, 10), page = parseInt(r.pdf_page, 10);
        if (isNaN(id) || typeof ocrFindDoc !== 'function' || typeof ocrOpenDocument !== 'function') { toast('تعذر فتح الوثيقة'); return; }
        ocrFindDoc(id).then(function (doc) {
            var known = (typeof ocrLoaded !== 'undefined' && ocrLoaded && !ocrUnavailable);
            if (!doc && known) { toast('هذه الوثيقة لم تعد موجودة في المستندات الممسوحة'); return; }
            if (!doc) doc = { id: id, db_id: null, title: bm.title || 'وثيقة ممسوحة', author: '', volume: '', kind: 'book', pdf_missing: false };
            ocrOpenDocument(doc, { pdf_page: isNaN(page) ? null : page }, null);
            var tries = 0;
            setTimeout(function f() {
                var m = markerFor(bm.id);
                if (m && scannedTabNow()) {
                    if (r.y != null && !isNaN(parseFloat(r.y))) scannedScrollTo(m);
                    m.classList.remove('bk-flash');
                    void m.offsetWidth;
                    m.classList.add('bk-flash');
                    setTimeout(function () { m.classList.remove('bk-flash'); }, 2100);
                    return;
                }
                if (++tries < 25) setTimeout(f, 200);
            }, 600);
        });
    }

    function scannedResolve(bm) {
        var info = (typeof resolveDocInfo === 'function') ? resolveDocInfo((bm.ref || {}).book_id) : null;
        return { title: (info && info.title) || bm.title, gone: !!(info && info.gone) };
    }

    function bookResolve(bm) {
        var t = bookTitleOf((bm.ref || {}).book_id);
        var loaded = (typeof books !== 'undefined') && books && books.length > 0;
        return { title: t || bm.title, gone: loaded && !t };
    }

    // ───────────── provider registry ─────────────

    function registerProvider(kind, p) { providers[kind] = p; }

    function decorateAll() {
        for (var k in providers) {
            if (providers.hasOwnProperty(k) && providers[k].decorate) {
                try { providers[k].decorate(); } catch (e) { console.error('Bookmarks decorate failed:', k, e); }
            }
        }
    }

    function refreshAll() {
        decorateAll();
        if (overlayEl && overlayEl.classList.contains('show')) renderPanel();
    }

    registerProvider('book', { label: 'الكتب', locate: bookLocate, decorate: bookDecorate, open: bookOpen, resolve: bookResolve });
    registerProvider('scanned', { label: 'المستندات الممسوحة', locate: scannedLocate, decorate: scannedDecorate, open: scannedOpen, resolve: scannedResolve });

    // ───────────── data actions ─────────────

    function load() {
        return http('GET', API).then(function (d) {
            store = d.bookmarks || [];
            reindex();
            refreshAll();
        }).catch(function (e) { console.error('Bookmarks load failed:', e); });
    }

    function pinHere(pin) {
        http('POST', API, {
            kind: pin.kind, ref_key: pin.ref_key, ref: pin.ref,
            title: pin.title, label: pin.label, snippet: pin.snippet
        }).then(function (d) {
            var bm = d.bookmark;
            if (!byKey[bm.ref_key]) store.unshift(bm);
            reindex();
            refreshAll();
            openPopover(bm.id, markerFor(bm.id), pin.point);
        }).catch(function (e) { console.error(e); toast('تعذر التثبيت'); });
    }

    function unpin(id) {
        http('DELETE', API + '/' + id).then(function () {
            store = store.filter(function (b) { return String(b.id) !== String(id); });
            reindex();
            refreshAll();
        }).catch(function (e) { console.error(e); toast('تعذرت الإزالة'); });
    }

    function saveNote(id, note) {
        return http('PATCH', API + '/' + id, { note: note }).then(function (d) {
            for (var i = 0; i < store.length; i++) {
                if (String(store[i].id) === String(id)) { store[i] = d.bookmark; break; }
            }
            reindex();
            refreshAll();
        }).catch(function (e) { console.error(e); toast('تعذر حفظ الملاحظة'); });
    }

    // ───────────── right-click menu ─────────────

    function closeMenu() {
        if (menuEl && menuEl.parentNode) menuEl.parentNode.removeChild(menuEl);
        menuEl = null;
    }

    function showMenu(x, y, items) {
        closeMenu();
        menuEl = mk('div', 'bk-menu');
        items.forEach(function (it) {
            if (it.sep) { menuEl.appendChild(mk('div', 'bk-menu-sep')); return; }
            var b = mk('button', 'bk-menu-item', it.label);
            b.type = 'button';
            // keep the text selection alive so "نسخ" can still copy it
            b.addEventListener('mousedown', function (e) { e.preventDefault(); });
            b.addEventListener('click', function () { closeMenu(); it.fn(); });
            menuEl.appendChild(b);
        });
        document.body.appendChild(menuEl);
        var w = menuEl.offsetWidth, h = menuEl.offsetHeight;
        menuEl.style.left = Math.max(4, Math.min(x, window.innerWidth - w - 4)) + 'px';
        menuEl.style.top = Math.max(4, Math.min(y, window.innerHeight - h - 4)) + 'px';
    }

    function copyText(text) {
        function fallback() { try { document.execCommand('copy'); } catch (e) { /* ignore */ } }
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).catch(fallback);
        } else {
            fallback();
        }
    }

    document.addEventListener('contextmenu', function (e) {
        if (e.shiftKey) return;                                    // browser's own menu
        if (e.target.closest && e.target.closest('.bk-menu,.bk-pop')) { e.preventDefault(); return; }
        var pin = null;
        for (var k in providers) {
            if (providers.hasOwnProperty(k) && providers[k].locate) {
                pin = providers[k].locate(e.target, e);
                if (pin) break;
            }
        }
        if (!pin) return;
        e.preventDefault();

        var items = [];
        var sel = window.getSelection ? window.getSelection() : null;
        var selText = (sel && !sel.isCollapsed) ? String(sel) : '';
        if (selText) {
            items.push({ label: 'نسخ', fn: function () { copyText(selText); } });
            items.push({ sep: true });
        }
        var bm = byKey[pin.ref_key];
        if (bm) {
            items.push({ label: 'تعديل الملاحظة', fn: function () {
                openPopover(bm.id, markerFor(bm.id), { x: e.clientX, y: e.clientY });
            } });
            items.push({ label: 'إزالة التثبيت', fn: function () { unpin(bm.id); } });
        } else {
            items.push({ label: 'أضف إلى المحفوظات', fn: function () { pinHere(pin); } });
        }
        showMenu(e.clientX, e.clientY, items);
    });

    // ───────────── note popover ─────────────

    function closePopover() {
        if (popEl && popEl.parentNode) popEl.parentNode.removeChild(popEl);
        popEl = null;
    }

    function openPopover(id, anchorEl, point) {
        closePopover();
        var bm = findById(id);
        if (!bm) return;
        popEl = mk('div', 'bk-pop');
        popEl.appendChild(mk('div', 'bk-pop-head', (bm.title ? bm.title + ' · ' : '') + showLabel(bm.label) +
            (bm.snippet ? ' — ' + bm.snippet.slice(0, 40) : '')));
        var ta = mk('textarea');
        ta.placeholder = 'ملاحظة (اختياري)';
        ta.value = bm.note || '';
        popEl.appendChild(ta);

        var actions = mk('div', 'bk-pop-actions');
        var del = mk('button', 'bk-btn', 'إزالة التثبيت');
        del.type = 'button';
        var save = mk('button', 'bk-btn bk-btn-primary', 'حفظ');
        save.type = 'button';
        actions.appendChild(save);
        actions.appendChild(del);
        popEl.appendChild(actions);

        function doSave() {
            var val = ta.value;
            closePopover();
            if (val !== (bm.note || '')) saveNote(id, val);
        }
        save.addEventListener('click', doSave);
        del.addEventListener('click', function () { closePopover(); unpin(id); });
        ta.addEventListener('keydown', function (e) {
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); doSave(); }
            else if (e.key === 'Escape') { e.stopPropagation(); closePopover(); }
        });

        document.body.appendChild(popEl);
        var w = popEl.offsetWidth, h = popEl.offsetHeight;
        var r = anchorEl ? (anchorEl.querySelector('.bk-pin-icon') || anchorEl).getBoundingClientRect() : null;
        // marker missing or scrolled out of view (long paragraph): anchor to the click point
        if ((!r || r.bottom < 0 || r.top > window.innerHeight) && point) {
            r = { left: point.x, right: point.x, top: point.y, bottom: point.y };
        }
        if (!r) r = { left: window.innerWidth / 2, right: window.innerWidth / 2, top: 80, bottom: 80 };
        var left = r.left - w - 8;
        if (left < 8) left = r.right + 8;
        left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
        var top = Math.max(8, Math.min(r.top, window.innerHeight - h - 8));
        popEl.style.left = left + 'px';
        popEl.style.top = top + 'px';
        ta.focus();
    }

    // click on a marker -> popover; click elsewhere -> close menu/popover
    document.addEventListener('click', function (e) {
        var pinEl = e.target.closest ? e.target.closest('.bk-pin') : null;
        if (pinEl) {
            e.preventDefault();
            e.stopPropagation();
            openPopover(pinEl.getAttribute('data-bk-id'), pinEl, { x: e.clientX, y: e.clientY });
        }
    }, true);

    document.addEventListener('mousedown', function (e) {
        var t = e.target;
        if (menuEl && !(t.closest && t.closest('.bk-menu'))) closeMenu();
        if (popEl && !(t.closest && (t.closest('.bk-pop') || t.closest('.bk-pin')))) closePopover();
    }, true);

    window.addEventListener('blur', closeMenu);
    window.addEventListener('resize', function () { closeMenu(); closePopover(); });
    document.addEventListener('scroll', closeMenu, true);

    // ───────────── list panel ─────────────

    function buildPanel() {
        if (overlayEl) return;
        overlayEl = mk('div', 'ai-block-modal-overlay hk-overlay');
        overlayEl.id = 'bk-overlay';
        var modal = mk('div', 'ai-block-modal hk-modal bk-modal');

        var head = mk('div', 'panel-header hk-modal-header');
        head.appendChild(mk('h3', '', 'المحفوظات'));
        var close = mk('button', 'ai-block-modal-close', '\u00d7');
        close.type = 'button';
        close.title = 'إغلاق';
        close.addEventListener('click', closePanel);
        head.appendChild(close);
        modal.appendChild(head);

        var box = mk('div', 'toc-search-box hk-search-box');
        searchEl = mk('input');
        searchEl.type = 'text';
        searchEl.dir = 'rtl';
        searchEl.placeholder = 'ابحث في المحفوظات...';
        searchEl.setAttribute('autocomplete', 'off');
        searchEl.addEventListener('input', renderPanel);
        box.appendChild(searchEl);
        modal.appendChild(box);

        filterRowEl = mk('div', 'bk-filter-row');
        filterSel = mk('select');
        filterSel.addEventListener('change', renderPanel);
        filterRowEl.appendChild(filterSel);
        modal.appendChild(filterRowEl);

        listEl = mk('div', 'bk-list');
        modal.appendChild(listEl);
        overlayEl.appendChild(modal);

        overlayEl.addEventListener('mousedown', function (e) { if (e.target === overlayEl) closePanel(); });
        document.body.appendChild(overlayEl);
    }

    function normalize(s) { return String(s || '').replace(TASHKEEL, '').toLowerCase(); }

    function kindLabel(kind) {
        return (providers[kind] && providers[kind].label) || kind;
    }

    function renderPanel() {
        if (!overlayEl) return;
        // filter select: only shown when more than one section has pins
        var kinds = [], i;
        for (i = 0; i < store.length; i++) if (kinds.indexOf(store[i].kind) < 0) kinds.push(store[i].kind);
        var current = filterSel.value;
        filterSel.innerHTML = '';
        var all = mk('option', '', 'كل الأقسام');
        all.value = '';
        filterSel.appendChild(all);
        kinds.forEach(function (k) {
            var o = mk('option', '', kindLabel(k));
            o.value = k;
            filterSel.appendChild(o);
        });
        filterSel.value = kinds.indexOf(current) >= 0 ? current : '';
        filterRowEl.style.display = kinds.length > 1 ? '' : 'none';

        var q = normalize(searchEl.value), kind = filterSel.value;
        listEl.innerHTML = '';
        var shown = 0;
        store.forEach(function (bm) {
            if (kind && bm.kind !== kind) return;
            if (q && normalize(bm.title + ' ' + showLabel(bm.label) + ' ' + bm.snippet + ' ' + bm.note).indexOf(q) < 0) return;
            shown++;

            var row = mk('div', 'bk-row');
            var main = mk('div', 'bk-row-main');
            var res = (providers[bm.kind] && providers[bm.kind].resolve) ? providers[bm.kind].resolve(bm) : null;
            var title = mk('div', 'bk-row-title', (res && res.title) || bm.title || kindLabel(bm.kind));
            if (res && res.gone) { row.className += ' bk-row-gone'; title.appendChild(mk('span', 'bk-row-label', 'محذوف')); }
            if (bm.label) title.appendChild(mk('span', 'bk-row-label', showLabel(bm.label)));
            main.appendChild(title);
            if (bm.snippet) main.appendChild(mk('div', 'bk-row-snippet', bm.snippet));
            if (bm.note) main.appendChild(mk('div', 'bk-row-note', bm.note));
            var d = new Date(bm.created_at + 'Z');
            if (!isNaN(d.getTime())) {
                main.appendChild(mk('div', 'bk-row-date',
                    d.toLocaleDateString('ar', { year: 'numeric', month: 'short', day: 'numeric' })));
            }
            main.addEventListener('click', function () {
                var p = providers[bm.kind];
                if (!p || !p.open) { toast('هذا القسم غير مدعوم حاليًا'); return; }
                closePanel();
                p.open(bm);
            });
            row.appendChild(main);

            var del = mk('button', 'bk-row-del', '\u00d7');
            del.type = 'button';
            del.title = 'إزالة';
            del.addEventListener('click', function (e) { e.stopPropagation(); unpin(bm.id); });
            row.appendChild(del);
            listEl.appendChild(row);
        });
        if (!shown) {
            listEl.appendChild(mk('div', 'bk-empty', store.length
                ? 'لا نتائج مطابقة.'
                : 'لا توجد محفوظات بعد. انقر بزر الفأرة الأيمن على أي موضع واختر «أضف إلى المحفوظات».'));
        }
    }

    function openPanel() {
        buildPanel();
        renderPanel();
        overlayEl.classList.add('show');
        searchEl.focus();
        // Scanned pins resolve their titles from the OCR list: make sure it is loaded, then redraw.
        var hasScanned = store.some(function (b) { return b.kind === 'scanned'; });
        if (hasScanned && typeof ocrLoaded !== 'undefined' && !ocrLoaded && typeof loadOcrLibrary === 'function') {
            Promise.resolve(loadOcrLibrary(true)).then(function () {
                if (overlayEl.classList.contains('show')) renderPanel();
            });
        }
    }

    function closePanel() {
        if (overlayEl) overlayEl.classList.remove('show');
    }

    function togglePanel() {
        if (overlayEl && overlayEl.classList.contains('show')) closePanel(); else openPanel();
    }

    document.addEventListener('keydown', function (e) {
        if (e.key !== 'Escape') return;
        if (popEl) { closePopover(); return; }
        if (menuEl) { closeMenu(); return; }
        if (overlayEl && overlayEl.classList.contains('show')) closePanel();
    });

    // ───────────── rail button ─────────────
    // Mounted right after the PDF-reader button of the left rail
    // (#side-rail, built by side-drawers.js), borrowing that button's own
    // classes/size so it looks identical. If the rail never appears, a small
    // fixed button is used instead.

    function buildRailButton(ref) {
        var btn = document.createElement(ref ? ref.tagName : 'button');
        if (ref) {
            btn.className = ref.className.replace(/(^|\s)(active|open|selected|is-active|is-open)(?=\s|$)/g, ' ').replace(/\s+/g, ' ').trim();
        }
        btn.className += (btn.className ? ' ' : '') + 'bk-rail-btn';
        if (btn.tagName === 'BUTTON') btn.type = 'button';
        btn.id = 'btn-bookmarks';
        btn.title = 'المحفوظات';
        btn.setAttribute('aria-label', 'المحفوظات');

        var inner = ref ? ref.firstElementChild : null;
        var holder = btn;
        if (inner && inner.tagName.toLowerCase() !== 'svg') {
            holder = document.createElement(inner.tagName);
            holder.className = inner.className;
            btn.appendChild(holder);
        }
        holder.innerHTML = ICON_RAIL;
        var refSvg = ref ? ref.querySelector('svg') : null;
        var mySvg = holder.querySelector('svg');
        if (refSvg && mySvg) {
            ['width', 'height'].forEach(function (a) {
                if (refSvg.getAttribute(a)) mySvg.setAttribute(a, refSvg.getAttribute(a));
            });
            var c = refSvg.getAttribute('class');
            if (c) mySvg.setAttribute('class', c);
        }
        btn.addEventListener('click', togglePanel);
        return btn;
    }

    function mountRail(attempt) {
        if (document.getElementById('btn-bookmarks')) return;
        var rail = document.getElementById('side-rail');
        if (rail && rail.children.length) {
            var ref = null, i;
            for (i = 0; i < rail.children.length; i++) {
                var c = rail.children[i];
                var hay = (c.id + ' ' + c.className + ' ' + (c.getAttribute('title') || '') + ' ' +
                           (c.getAttribute('aria-label') || '') + ' ' + (c.getAttribute('data-drawer') || '')).toLowerCase();
                if (/pdf/.test(hay)) { ref = c; break; }
            }
            if (!ref) ref = rail.children[rail.children.length - 1];
            ref.parentNode.insertBefore(buildRailButton(ref), ref.nextSibling);
            return;
        }
        if (attempt < 60) {
            setTimeout(function () { mountRail(attempt + 1); }, 100);
            return;
        }
        var fb = buildRailButton(null);
        fb.className += ' bk-rail-fallback';
        fb.innerHTML = ICON_RAIL;
        document.body.appendChild(fb);
    }

    // ───────────── init ─────────────

    function init() {
        var bc = document.getElementById('book-content');
        if (bc && window.MutationObserver) {
            var t = null;
            new MutationObserver(function (muts) {
                var relevant = false;
                for (var i = 0; i < muts.length && !relevant; i++) {
                    var lists = [muts[i].addedNodes, muts[i].removedNodes];
                    for (var l = 0; l < 2 && !relevant; l++) {
                        for (var n = 0; n < lists[l].length; n++) {
                            var node = lists[l][n];
                            if (!(node.nodeType === 1 && node.classList.contains('bk-pin'))) { relevant = true; break; }
                        }
                    }
                }
                if (!relevant) return;
                clearTimeout(t);
                t = setTimeout(decorateAll, 150);
            }).observe(bc, { childList: true, subtree: true });
        }
        var sv = document.getElementById('scanned-viewer');
        if (sv && window.MutationObserver) {
            // pdf.js clears a page placeholder whenever it (re)renders it, which removes the pin: put it back.
            var t2 = null;
            new MutationObserver(function (muts) {
                var relevant = false;
                for (var i = 0; i < muts.length && !relevant; i++) {
                    var lists = [muts[i].addedNodes, muts[i].removedNodes];
                    for (var l = 0; l < 2 && !relevant; l++) {
                        for (var n = 0; n < lists[l].length; n++) {
                            var node = lists[l][n];
                            if (!(node.nodeType === 1 && node.classList.contains('bk-pin'))) { relevant = true; break; }
                        }
                    }
                }
                if (!relevant) return;
                clearTimeout(t2);
                t2 = setTimeout(scannedDecorate, 150);
            }).observe(sv, { childList: true, subtree: true });
        }
        var st = document.createElement('style');
        st.textContent = '.bk-pin.bk-pin-scanned{position:absolute!important;top:4px;right:6px;left:auto;width:24px;height:34px;' +
            'display:block!important;z-index:6;cursor:pointer;color:var(--accent,#8b6914)}' +
            '.bk-pin.bk-pin-scanned .bk-pin-icon{position:absolute!important;top:12px;right:0;left:auto}' +
            '.bk-row-gone{opacity:.6}' +
            '.bk-row-label{display:inline-block;margin-inline-start:.6em;font-size:.85em;opacity:.75;white-space:nowrap}';
        document.head.appendChild(st);
        mountRail(0);
        load();
    }

    window.Bookmarks = {
        registerProvider: registerProvider,
        makeMarker: makeMarker,
        all: function () { return store.slice(); },
        refresh: decorateAll,
        open: openPanel
    };

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})();
