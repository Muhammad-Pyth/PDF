// search-history.js -- remembers the words typed into each search/filter box
// and offers them again (with an X per entry) when the box is clicked.
//
// Persistence is ACROSS sessions, through the unified UI-state store
// (uiStateGet / uiStateSet in app.js -> /api/ui-state -> ui_state.json), under
// the key 'search_history': { boxId: [newest, ..., oldest] }. The key must
// exist in _UI_STATE_DEFAULTS in app.py or the server drops it.
//
// Pure event delegation on document, so boxes in ANY module (including ones
// created later) work without editing that module: add the input's id to
// SH_BOX_IDS, or put a data-search-history="some-key" attribute on the input.
(function () {
    'use strict';

    var SH_STATE_KEY = 'search_history';
    var SH_MAX_ENTRIES = 20;   // per box; oldest dropped first
    var SH_MIN_LEN = 2;        // shorter terms are not remembered
    var SH_BOX_IDS = [
        'sidebar-search-input',
        'toc-search-input',
        'cat-search-input',
        'hk-search-input',
        'qp-search-input',
        'm3ajim-search-input',
        'ai-scope-filter'
    ];

    var dd = null;            // the one shared dropdown element
    var activeInput = null;   // the input the dropdown is currently shown for
    var rafId = 0;            // pending animation frame of the position tracker (0 = not running)
    var lastRect = '';        // last input position the dropdown was placed for

    function boxKey(el) {
        return el.id || el.getAttribute('data-search-history') || '';
    }

    function isHistoryBox(el) {
        if (!el || el.tagName !== 'INPUT') return false;
        if (el.disabled || el.readOnly) return false;
        if (!boxKey(el)) return false;
        return SH_BOX_IDS.indexOf(el.id) !== -1 || el.hasAttribute('data-search-history');
    }

    function cleanTerm(text) {
        return String(text || '').replace(/\s+/g, ' ').trim();
    }

    // The store is loaded once by app.js; wait for that before any read/write.
    function whenReady(fn) {
        if (typeof uiStateLoad === 'function') uiStateLoad().then(fn);
    }

    function readList(key) {
        if (typeof uiStateGet !== 'function') return [];
        var all = uiStateGet(SH_STATE_KEY, {});
        var list = all && all[key];
        if (!Array.isArray(list)) return [];
        return list.filter(function (t) { return typeof t === 'string' && t; });
    }

    function writeList(key, list) {
        if (typeof uiStateGet !== 'function' || typeof uiStateSet !== 'function') return;
        // If the server copy was never really read, writing would replace it
        // with a partial one -- skip, same caution as the rest of the store.
        if (typeof uiStateLoadedOk !== 'undefined' && !uiStateLoadedOk) return;
        var all = uiStateGet(SH_STATE_KEY, {});
        var next = {};
        Object.keys(all || {}).forEach(function (k) { next[k] = all[k]; });
        next[key] = list;
        uiStateSet(SH_STATE_KEY, next);
    }

    function remember(input) {
        var key = boxKey(input);
        var term = cleanTerm(input.value);
        if (!key || term.length < SH_MIN_LEN) return;
        whenReady(function () {
            var list = readList(key);
            if (list[0] === term) return;
            list = list.filter(function (t) { return t !== term; });
            list.unshift(term);
            if (list.length > SH_MAX_ENTRIES) list.length = SH_MAX_ENTRIES;
            writeList(key, list);
        });
    }

    function forget(key, term) {
        whenReady(function () {
            writeList(key, readList(key).filter(function (t) { return t !== term; }));
        });
    }

    function ensureDropdown() {
        if (dd) return dd;
        dd = document.createElement('div');
        dd.className = 'sh-dropdown';
        dd.dir = 'rtl';
        dd.style.display = 'none';
        // Keep focus in the input while the dropdown is clicked.
        dd.addEventListener('mousedown', function (e) { e.preventDefault(); });
        dd.addEventListener('click', onDropdownClick);
        document.body.appendChild(dd);
        return dd;
    }

    function hide() {
        if (dd) dd.style.display = 'none';
        if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    }

    // Put the dropdown under (or, if there is no room, over) the input.
    function place(input) {
        var r = input.getBoundingClientRect();
        var width = Math.max(r.width, 160);
        dd.style.width = width + 'px';
        dd.style.left = Math.max(4, Math.min(r.left, window.innerWidth - width - 4)) + 'px';
        dd.style.top = (r.bottom + 2) + 'px';
        var h = dd.offsetHeight;
        if (r.bottom + 2 + h > window.innerHeight && r.top - 2 - h > 0) {
            dd.style.top = (r.top - 2 - h) + 'px';   // not enough room below: open upward
        }
    }

    // While the dropdown is open, follow its input: modals/drawers that re-center,
    // slide or resize move the box without firing any event we listen to. Hides the
    // dropdown if the input is gone, hidden or no longer focused. Runs only while open.
    function track() {
        lastRect = '';
        if (rafId) return;
        (function tick() {
            rafId = 0;
            if (!dd || dd.style.display === 'none') return;
            var el = activeInput;
            if (!el || !el.isConnected || document.activeElement !== el) { hide(); return; }
            var r = el.getBoundingClientRect();
            if (!r.width && !r.height) { hide(); return; }
            var sig = r.left + ',' + r.top + ',' + r.width + ',' + r.height;
            if (sig !== lastRect) { lastRect = sig; place(el); }
            rafId = requestAnimationFrame(tick);
        })();
    }

    function show(input) {
        whenReady(function () {
            if (document.activeElement !== input) return;
            var typed = cleanTerm(input.value);
            var typedLower = typed.toLowerCase();
            var items = readList(boxKey(input)).filter(function (t) {
                return t !== typed && (!typedLower || t.toLowerCase().indexOf(typedLower) !== -1);
            });
            if (!items.length) { hide(); return; }

            ensureDropdown();
            dd.textContent = '';
            items.forEach(function (term) {
                var row = document.createElement('div');
                row.className = 'sh-item';
                row.dataset.term = term;
                var label = document.createElement('span');
                label.className = 'sh-term';
                label.dir = 'auto';
                label.textContent = term;
                var del = document.createElement('button');
                del.type = 'button';
                del.className = 'sh-del';
                del.textContent = '\u00D7';
                del.title = '\u062D\u0630\u0641 \u0645\u0646 \u0627\u0644\u0633\u062C\u0644';
                del.setAttribute('aria-label', del.title);
                row.appendChild(label);
                row.appendChild(del);
                dd.appendChild(row);
            });

            dd.style.display = 'block';
            track();   // places it right away, then keeps it under the input
        });
    }

    function choose(term) {
        var input = activeInput;
        hide();
        if (!input) return;
        input.value = term;
        // Same events a user typing + pressing Enter would produce, so each
        // box's own handlers (live filter, semantic search on Enter) run.
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.focus();
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    }

    function onDropdownClick(e) {
        var row = e.target.closest ? e.target.closest('.sh-item') : null;
        if (!row || !activeInput) return;
        var term = row.dataset.term;
        if (e.target.closest('.sh-del')) {
            e.stopPropagation();
            forget(boxKey(activeInput), term);
            row.remove();                        // instant feedback; store updates right behind
            if (!dd.querySelector('.sh-item')) hide();
            return;
        }
        choose(term);
    }

    document.addEventListener('focusin', function (e) {
        if (!isHistoryBox(e.target)) return;
        // The browser's own autocomplete would sit on top of ours.
        e.target.setAttribute('autocomplete', 'off');
        activeInput = e.target;
        show(e.target);
    }, true);

    document.addEventListener('click', function (e) {
        if (!isHistoryBox(e.target)) return;
        activeInput = e.target;
        show(e.target);
    }, true);

    document.addEventListener('input', function (e) {
        if (e.target === activeInput) show(e.target);
    }, true);

    document.addEventListener('keydown', function (e) {
        if (!isHistoryBox(e.target)) return;
        if (e.key === 'Enter' && !e.isComposing) { remember(e.target); hide(); }
        else if (e.key === 'Escape' || e.key === 'Tab') hide();
    }, true);

    document.addEventListener('change', function (e) {
        if (isHistoryBox(e.target)) remember(e.target);   // fires when the box loses focus after an edit
    }, true);

    document.addEventListener('focusout', function (e) {
        if (e.target === activeInput) hide();
    }, true);

    document.addEventListener('mousedown', function (e) {
        if (dd && dd.style.display !== 'none' && !dd.contains(e.target) && e.target !== activeInput) hide();
    }, true);

    window.addEventListener('resize', hide);
    window.addEventListener('scroll', function (e) {
        if (dd && e.target && dd.contains(e.target)) return;
        hide();
    }, true);
})();
