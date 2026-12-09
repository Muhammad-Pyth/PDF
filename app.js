// ── Unified UI-state store (server-side, replaces localStorage) ──
// Every "last used / last chosen" value that previously lived in
// localStorage (font, last-read book + scroll position, focus-mode
// books, sidebar/curtain widths, curtain open state, and — from qp.js —
// last-picked tafsir/e3rab/asbab/nasekh books + last-picked translation)
// now lives server-side in a single JSON file (see /api/ui-state and
// ui_state.json in app.py), alongside the crosswalk toggle it was merged
// with. This is because localStorage is scoped to one browser/profile —
// it's silently lost under a different browser, private browsing, a
// cleared cache, or a wrapped desktop launcher with an ephemeral
// profile — whereas a server-side file survives all of those, exactly
// like the app's other persisted data (library.db, ask_history.db).
//
// Fetched ONCE on page load (see the DOMContentLoaded handler below,
// which now waits on this before running any setup function that reads
// a preference) and cached here for synchronous reads thereafter — nothing
// re-fetches per read, avoiding a round-trip on every render. Writes
// (uiStateSet) are fire-and-forget POSTs: the local cache is updated
// immediately (so the same-tab UI is always consistent even if the
// network is slow/offline) and the server call just persists it for next
// time; a failed write is logged, never surfaced to the user, matching
// the previous try/catch-and-ignore localStorage convention.
var uiState = {};       // populated by uiStateLoad() before first use
var uiStateReady = null; // the in-flight/resolved load promise
var uiStateLoadedOk = false; // true only if /api/ui-state was really read (false => `uiState` is just empty defaults)

// ── Arabic-aware collation ──
// A raw localeCompare (or Python's sorted()) orders Arabic titles by
// codepoint, which scatters them for three reasons that have nothing to
// do with the word being sorted: the أل التعريف prefix (so الأذكار and
// الفتح sort under alif and lam respectively rather than under hamza and
// fa), tashkeel/tatweel marks sitting inside the string, and the
// orthographic variants (أ/إ/آ vs ا, ى vs ي, ة vs ه) that a reader treats
// as the same letter. arSortKey() folds all three away and is used for
// BOTH the أبجدي book sort here and the category-list sort server-side
// (_ar_sort_key in app.py mirrors it), so the two panes order names the
// same way instead of disagreeing.
//
// arNormalize() alone (no article stripping) is the right helper for
// match/filter comparisons; arSortKey() adds the leading-article strip,
// which is wanted for ordering but not for matching.
var AR_DIACRITICS_RE = /[\u064B-\u0652\u0670\u0640\u06D6-\u06ED]/g;
var AR_PUNCT_RE = /[«»"'‘’“”\[\](){}.,،؛:!?؟\-_—–\/\\|]/g;

function arNormalize(text) {
    if (!text) return '';
    return String(text)
        .replace(AR_DIACRITICS_RE, '')
        .replace(/[أإآٱ]/g, 'ا')
        .replace(/[ىئ]/g, 'ي')
        .replace(/ؤ/g, 'و')
        .replace(/ة/g, 'ه')
        .replace(AR_PUNCT_RE, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function arSortKey(text) {
    // Strip a leading أل التعريف only — an interior "ال" is part of the
    // word being sorted and must stay.
    return arNormalize(text).replace(/^ال\s*/, '');
}

function arCompare(a, b) {
    return arSortKey(a).localeCompare(arSortKey(b), 'ar');
}

// GET + parse JSON, retrying a failed or cut-off response (e.g. right after a
// server restart: ERR_CONTENT_LENGTH_MISMATCH) twice, after 0.5s then 1s --
// at most ~1.5s of waiting in total. Rejects with the last error if all fail.
function fetchJsonRetry(url, retries, delayMs) {
    return fetch(url)
        .then(function(res) {
            if (!res.ok) throw new Error('HTTP ' + res.status);
            return res.json();
        })
        .catch(function(err) {
            if (retries <= 0) throw err;
            return new Promise(function(resolve) { setTimeout(resolve, delayMs); })
                .then(function() { return fetchJsonRetry(url, retries - 1, delayMs * 2); });
        });
}

// Small top banner shown while the server is unreachable (created on demand,
// styled inline so no HTML/CSS file needs to change).
function showReconnectBanner(show) {
    var el = document.getElementById('reconnect-banner');
    if (!show) { if (el) el.remove(); return; }
    if (el) return;
    el = document.createElement('div');
    el.id = 'reconnect-banner';
    el.dir = 'rtl';
    el.textContent = 'تعذّر الاتصال بالخادم… جارٍ إعادة المحاولة';
    el.style.cssText = 'position:fixed;top:0;left:50%;transform:translateX(-50%);z-index:99999;' +
        'background:#8a6d1d;color:#fff;padding:6px 16px;border-radius:0 0 8px 8px;font-size:14px;';
    document.body.appendChild(el);
}

// fetchJsonRetry's quick retries first (0.5s, 1s). Only if those are all
// exhausted: show the banner and keep trying once every 2s until the server
// answers, then hide the banner and resolve as normal. Never rejects.
function fetchJsonPersistent(url) {
    function pollUntilOk() {
        return new Promise(function(resolve) { setTimeout(resolve, 2000); })
            .then(function() { return fetchJsonRetry(url, 0, 0); })
            .catch(pollUntilOk);
    }
    return fetchJsonRetry(url, 2, 500).catch(function() {
        showReconnectBanner(true);
        return pollUntilOk().then(function(data) {
            showReconnectBanner(false);
            return data;
        });
    });
}

function uiStateLoad() {
    if (uiStateReady) return uiStateReady;
    uiStateReady = fetchJsonPersistent('/api/ui-state')
        .then(function(data) { uiState = data || {}; uiStateLoadedOk = true; return uiState; })
        .catch(function(err) {
            console.error('ui-state fetch failed, using in-memory defaults:', err);
            uiState = {};
            return uiState;
        });
    return uiStateReady;
}

// Synchronous read from the already-loaded cache. Call only after
// uiStateLoad()'s promise has resolved (true for every setup function
// invoked from inside the DOMContentLoaded handler below).
function uiStateGet(key, fallback) {
    var value = uiState[key];
    return (value === undefined || value === null) ? fallback : value;
}

// Updates the local cache immediately and fires a best-effort POST to
// persist it. Never throws; a failed save just means next session falls
// back to the last successfully-saved value, same risk profile as the
// old try/catch localStorage.setItem calls.
// opts.keepalive: lets the request outlive the page (used by the pagehide/
// visibilitychange flush, so a tab/curtain change made just before closing
// the app still reaches the server). Only set for that path -- browsers cap
// keepalive bodies at 64KB, which an ordinary save shouldn't be subject to.
function uiStateSet(key, value, opts) {
    uiState[key] = value;
    var patch = {};
    patch[key] = value;
    var init = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch)
    };
    if (opts && opts.keepalive) init.keepalive = true;
    fetch('/api/ui-state', init).catch(function(err) { console.error('ui-state save failed for ' + key + ':', err); });
}

// ── State ──
// currentBookId, currentSlidesData, currentBookStructure, pdfPaneActive,
// pdfLinked, pdfLastKnownPage, and renderToken are now defined in
// tabs.js (loaded before this file) as accessors backed by the ACTIVE
// tab's state -- see tabs.js's "Compat shims" section. They are used
// below exactly as before; only their declaration moved.
//
// pdfLinked: this book's link status, refreshed by refreshPdfLinkStatus
// (called from loadBookContent, for whichever tab is active at the
// time) or, for a background tab being lazy-loaded, by a separate
// tab-scoped fetch in loadRestoredTabContent that sets tab.pdfLinked
// directly without going through refreshPdfLinkStatus at all (see that
// function's own comment for why: refreshPdfLinkStatus assumes it's
// always operating on the currently-active tab, which isn't true for a
// background load).
var books = [];
var tashkeelVisible = true; // intentionally global, not per-tab (team decision)
var CHUNK_SIZE = 40;          // slides rendered per progressive batch (keeps huge books from freezing the tab)
var searchScope = 'all';
// 'nav' (default): search box matches book titles + heading text, library-
//   wide, with the current/all scope options hidden (a quick-jump index).
// 'content': matches page body text only, scoped by current/all — entered
//   by toggling the بحث button, which trades title/heading matching away
//   for scoped full-text search.
var searchMode = 'nav';
var aiScopeBookIds = [];   // selected IDs for Ask retrieval scoping (library books AND scanned documents: the latter are in the reserved OCR id range); empty = everything

// ═══════════════════════════════════════════════════════════════
//  CROSSWALK MASTER TOGGLE (cross-referencing feature)
// ═══════════════════════════════════════════════════════════════
// Every later crosswalk-consuming feature (reader/Quran/Hadith citation
// spans, translation display, hover popovers) MUST check this flag before
// doing any extra fetch/render work — that's what makes OFF a true, zero-
// cost no-op rather than just a visual hide. Loaded once on page load from
// the backend's persisted state (see /api/crosswalk/status in app.py) and
// kept in sync with the toggle button's own click handler below.
var crosswalkEnabled = false;

function initCrosswalkToggle() {
    var btn = document.getElementById('btn-crosswalk-toggle');
    if (!btn) return;

    fetch('/api/crosswalk/status')
        .then(function(res) { return res.json(); })
        .then(function(data) {
            crosswalkEnabled = !!data.enabled;
            btn.classList.toggle('active-toggle', crosswalkEnabled);
        })
        .catch(function(err) { console.error('crosswalk status fetch failed:', err); });

    btn.addEventListener('click', function() {
        fetch('/api/crosswalk/toggle', { method: 'POST' })
            .then(function(res) { return res.json(); })
            .then(function(data) {
                crosswalkEnabled = !!data.enabled;
                btn.classList.toggle('active-toggle', crosswalkEnabled);
                // Apply the flag flip to whatever's ALREADY on screen, rather
                // than waiting for the next natural re-render (page turn,
                // book reopen, modal reopen). Without this, the toggle's
                // effect was invisible until something else happened to
                // rebuild the DOM — the bug this whole block fixes.
                if (crosswalkEnabled) {
                    rescanXrefForVisibleContent();
                    if (typeof qpRescanXrefForVisibleContent === 'function') qpRescanXrefForVisibleContent();
                } else {
                    unwrapXrefForVisibleContent();
                    if (typeof qpUnwrapXrefForVisibleContent === 'function') qpUnwrapXrefForVisibleContent();
                }
            })
            .catch(function(err) { console.error('crosswalk toggle failed:', err); });
    });
}

// Removes every xref span currently inside `container`, restoring plain
// text nodes in their place (DOM surgery, not a CSS hide — chosen so
// toggle-OFF is indistinguishable from crosswalk never having run).
// `.normalize()` merges the restored text node back with its neighbors,
// so a later re-wrap's indexOf-based search isn't tripped up by a text
// node boundary sitting in the middle of what should be one string.
function unwrapXrefSpansIn(container) {
    if (!container) return;
    container.querySelectorAll('.xref-ayah, .xref-hadith').forEach(function(span) {
        var parent = span.parentNode;
        if (!parent) return;
        parent.replaceChild(document.createTextNode(span.textContent), span);
        parent.normalize();
    });
}

// Toggle-OFF handler for the library reader + hadith module (the two
// crosswalk hosts this file owns). qp.js's own hosts are handled by
// qpUnwrapXrefForVisibleContent(), called separately since qp.js is
// intentionally self-contained (see its Step 6 comment).
function unwrapXrefForVisibleContent() {
    unwrapXrefSpansIn(bookContent);
    if (typeof hkDetailBody !== 'undefined' && hkDetailBody) unwrapXrefSpansIn(hkDetailBody);
}

// Toggle-ON handler: re-runs the same lookups the initial render would
// have done, against whatever's already sitting in the DOM. Safe to call
// even on content that already has spans — wrapXrefMatch's TreeWalker
// rejects text already inside an existing xref span, so a match that's
// already applied is simply a no-op the second time, not a double-wrap.
function rescanXrefForVisibleContent() {
    // Library reader: currentSlidesData holds every slide of the current
    // book (not just the rendered chunks) — applyXrefToChunk itself only
    // touches slides it can find in the DOM via querySelector, so passing
    // the full list here is safe and mirrors how appendRemainingChunks
    // already calls it per chunk as more of the book renders in.
    if (typeof currentSlidesData !== 'undefined' && currentSlidesData && currentSlidesData.length) {
        applyXrefToChunk(currentSlidesData, renderToken);
    }
    // Hadith module: only the single currently-open hadith entry (if any)
    // has a rendered .hk-nass to scan — group entries render a different
    // aggregated nass that applyXrefToHadithNass deliberately skips (see
    // its own comment).
    if (typeof hkDetailStacks !== 'undefined' && typeof hkMode !== 'undefined') {
        var stack = hkDetailStacks[hkMode];
        var entry = stack && stack[stack.length - 1];
        if (entry && entry.type === 'hadith') applyXrefToHadithNass(entry);
    }
}

// Arabic diacritics (tashkeel) range — matches the same characters the
// server strips for search normalization, so toggling is predictable.
var TASHKEEL_REGEX = /[\u064B-\u065F\u0670]/g;

// ── DOM Elements ──
var bookTree = document.getElementById('book-tree');
var bookContent = document.getElementById('book-content');
var welcome = document.getElementById('welcome');
var reader = document.getElementById('reader');
var sidebar = document.getElementById('sidebar');
var layoutSplitter = document.getElementById('layout-splitter');
var catCurtain = document.getElementById('cat-curtain');
var catToggleIcon = document.getElementById('btn-cat-toggle');
var catResizeHandle = document.getElementById('cat-resize-handle');
var catSearchInput = document.getElementById('cat-search-input');
var catSearchClear = document.getElementById('cat-search-clear');
var catTree = document.getElementById('cat-tree');
// OCR curtain (المقالات والكتب الممسوحة) -- see the OCR CURTAIN block further down
var ocrCurtain = document.getElementById('ocr-curtain');
var ocrToggleIcon = document.getElementById('btn-ocr-toggle');
var ocrResizeHandle = document.getElementById('ocr-resize-handle');
var ocrSearchInput = document.getElementById('ocr-search-input');
var ocrSearchClear = document.getElementById('ocr-search-clear');
var ocrScroll = document.getElementById('ocr-scroll');
var ocrArticlesList = document.getElementById('ocr-articles-list');
var ocrArticlesCount = document.getElementById('ocr-articles-count');
var ocrBooksTree = document.getElementById('ocr-books-tree');
var ocrBooksCount = document.getElementById('ocr-books-count');
var ocrStatus = document.getElementById('ocr-status');
// Scanned-document reader (Step 4) -- see the SCANNED READER block further down
var scannedView = document.getElementById('scanned-view');
var sidebarSearchInput = document.getElementById('sidebar-search-input');
var sidebarSearchClear = document.getElementById('sidebar-search-clear');
var sidebarSearchResults = document.getElementById('sidebar-search-results');
var sidebarSearchScope = document.querySelector('.sidebar-search-scope');
var lblSearchAllVolumes = document.getElementById('lbl-search-all-volumes');
var chkSearchAllVolumes = document.getElementById('chk-search-all-volumes');
var lblSearchSemantic = document.getElementById('lbl-search-semantic');
var chkSearchSemantic = document.getElementById('chk-search-semantic');
var btnSearchSemanticGo = document.getElementById('sidebar-search-go');
var tocSearchInput = document.getElementById('toc-search-input');
var tocSearchClear = document.getElementById('toc-search-clear');
var btnSearchToggle = document.getElementById('btn-search-toggle');
var aiPanel = document.getElementById('ai-panel');
var aiMessages = document.getElementById('ai-messages');
var aiInput = document.getElementById('ai-input');
var aiAgentSelect = document.getElementById('ai-agent');
// Fill the Ask model dropdown from the server (config.ini decides which models
// exist). The static Gemini <option> in index.html stays as the fallback if
// this request fails.
(function loadAiAgents() {
    if (!aiAgentSelect) return;
    fetch('/api/ai_agents')
        .then(function(res) { return res.json(); })
        .then(function(data) {
            var agents = data && data.agents;
            if (!agents || !agents.length) return;
            var current = aiAgentSelect.value;
            aiAgentSelect.innerHTML = '';
            agents.forEach(function(a) {
                var opt = document.createElement('option');
                opt.value = a.id;
                opt.textContent = a.name;
                aiAgentSelect.appendChild(opt);
            });
            if (agents.some(function(a) { return a.id === current; })) aiAgentSelect.value = current;
        })
        .catch(function(err) { console.error('ai_agents load failed:', err); });
})();
var aiAnswerModeSelect = document.getElementById('ai-answer-mode');
var btnAiScope = document.getElementById('btn-ai-scope');
var aiScopeLabel = document.getElementById('ai-scope-label');
var aiScopePanel = document.getElementById('ai-scope-panel');
var aiScopeFilter = document.getElementById('ai-scope-filter');
var aiScopeSelectAll = document.getElementById('ai-scope-select-all');
var aiScopeClear = document.getElementById('ai-scope-clear');
var aiScopeBookList = document.getElementById('ai-scope-book-list');
var fontSelector = document.getElementById('font-selector');
var aiSettingsPane = document.getElementById('ai-settings-pane');
var btnAiSettingsCollapse = document.getElementById('btn-ai-settings-collapse');
var btnAiDeleteSelected = document.getElementById('btn-ai-delete-selected');

// Multi-select state for the Ask history list. `aiBlockWrappersById` maps a
// saved block's id to its rendered `.ai-history-block` element so both the
// bulk-delete success handler and the existing single-block مسح path can
// remove exactly the right DOM node without a re-render/re-fetch. Only
// blocks with a real (persisted) id are ever added to either — an
// in-flight/unsaved block can't be selected, same restriction the
// existing per-block مسح button already has.
var aiSelectedBlockIds = new Set();
var aiBlockWrappersById = {};

// ── Init ──
// uiStateLoad() runs first and everything that reads a persisted
// preference (font, sidebar/curtain width, curtain open state, last
// session, focus mode) is deferred until it resolves, since those setup
// functions read uiState synchronously. Functions with no preference
// dependency (event listeners, tashkeel toggle, search, modals) don't
// strictly need to wait, but are kept in this single sequence for
// readability/maintainability rather than splitting init into two paths.
document.addEventListener('DOMContentLoaded', function() {
    // Tell the boot watchdog in index.html's <head> that the scripts really
    // loaded and started (tabs.js is a hard dependency). Deliberately set
    // before uiStateLoad(): it must not depend on the server being up.
    if (typeof closeTab === 'function' && Array.isArray(tabs)) window.__appBooted = true;

    uiStateLoad().then(function() {
        setupEventListeners();
        setupFontSwitcher();
        setupTashkeelToggle();
        setupSidebarSearch();
        setupHkSearch();
        setupHkTashkeelToggle();
        setupDorarEng();
        setupTOCSearch();
        setupSplitter();
        setupSidebarCollapse();
        setupCatCurtain();
        setupCatSearch();
        setupOcrCurtain();
        setupScannedReader();   // before the tab restore below: a scanned tab can be the one restored
        setupSessionRestore();
        setupPdfToggle();
        setupAppAlertModal();
        setupAppConfirmModal();
        setupTocReportModal();
        initCrosswalkToggle();
        setupBookSort();   // must precede loadBooks(): renderBookTree reads currentSortMode
        loadBooks().then(function() {
            restoreTabsFromServer();
            // Legacy fallback: only matters on a user's first load right
            // after this feature ships, before reading_tabs has ever been
            // written -- restoreTabsFromServer will have found nothing to
            // restore in that case (its own tab already carries no
            // focusState), so the old global focus-mode key is still
            // worth honoring once, rather than silently losing where they
            // left focus mode. Once reading_tabs exists for this user
            // (i.e. from here on), this branch is unreachable, since a
            // non-empty reading_tabs will always be present.
            if (!hasMultipleTabs() && !getActiveTab().bookId) {
                restoreFocusMode();
            }
        });
    resumeImportTocAllIfRunning();
    resumeEmbedIfRunning();
    // General catch-all for any of the seven library-write operations
    // still running server-side on page load — resumeImportTocAllIfRunning
    // above already covers the backgrounded bulk-import case specifically
    // (and also polls its progress), but a slow synchronous request
    // (embeddings, a single-book TOC import, etc.) left running from a
    // not-yet-finished tab can also still hold the lock; this picks that
    // up too. Harmless overlap with the call above if both happen to see
    // the same busy state — setLibraryOpsBusy() is idempotent.
    syncLibraryWriteLockUI();

    // Let the user dismiss a search-term highlight by clicking anywhere on
    // the page, rather than it persisting until the next navigation
    // overwrites it. Safe to attach once here: highlightInSlide() is only
    // ever invoked asynchronously (via setTimeout retries in
    // scrollToAnchorWhenReady/scrollToSlideWhenReady, after the triggering
    // click has already finished), so this listener never races with or
    // immediately undoes a highlight that a click just created.
    document.addEventListener('click', function() {
        clearHighlights();
    });
    }); // end uiStateLoad().then(...)
});

// ── Event Listeners ──
function setupEventListeners() {
    document.getElementById('btn-refresh').addEventListener('click', refreshLibrary);
    document.getElementById('btn-embed').addEventListener('click', onEmbedButtonClick);
    // Hint for the hidden Shift+click action (see startLibraryReembed). Done before setEmbedBtnTitle()
    // first runs, so the hint is part of the tooltip it restores.
    document.getElementById('btn-embed').title += ' — Shift+نقر: إعادة بناء كل التمثيلات من جديد';
    document.getElementById('btn-import-toc-all').addEventListener('click', startImportTocAll);
    document.getElementById('btn-import-toc-all-stop').addEventListener('click', stopImportTocAll);
    document.getElementById('btn-embed-cancel').addEventListener('click', cancelEmbedding);
    // بحث toggles between two search modes: by default the search box is a
    // quick title/heading index (no scope options, always library-wide);
    // toggling reveals the current-book/whole-library scope options and
    // switches to scoped full-text page-content search instead.
    document.getElementById('btn-search-toggle').addEventListener('click', toggleContentSearchMode);
    document.getElementById('btn-ai-toggle').addEventListener('click', function() { toggleAI(true); });
    document.getElementById('close-ai').addEventListener('click', function() { toggleAI(false); });
    document.getElementById('btn-send-ai').addEventListener('click', sendAIQuestion);
    document.getElementById('btn-ai-clear-all').addEventListener('click', clearAllAskHistory);
    document.getElementById('btn-ai-delete-selected').addEventListener('click', bulkDeleteSelectedBlocks);
    btnAiSettingsCollapse.addEventListener('click', function() {
        var willCollapse = !aiSettingsPane.classList.contains('collapsed');
        aiSettingsPane.classList.toggle('collapsed', willCollapse);
        btnAiSettingsCollapse.textContent = willCollapse ? '▸' : '▾';
        btnAiSettingsCollapse.setAttribute('aria-expanded', willCollapse ? 'false' : 'true');
    });
    btnAiScope.addEventListener('click', function(e) {
        e.stopPropagation();
        var willShow = aiScopePanel.classList.contains('hidden');
        aiScopePanel.classList.toggle('hidden', !willShow);
        if (willShow) {
            renderAiScopeBookList();
            aiScopeRefreshOcrDocs();
        }
    });
    aiScopeFilter.addEventListener('input', renderAiScopeBookList);
    aiScopeSelectAll.addEventListener('click', function(e) {
        e.stopPropagation();
        var filtered = getAiScopeFilteredBooks();
        var filteredOcr = getAiScopeFilteredOcrDocs();
        filtered.concat(filteredOcr.articles, filteredOcr.books).forEach(function(b) {
            if (aiScopeBookIds.indexOf(b.id) === -1) aiScopeBookIds.push(b.id);
        });
        renderAiScopeBookList();
        updateAiScopeLabel();
    });
    aiScopeClear.addEventListener('click', function(e) {
        e.stopPropagation();
        aiScopeBookIds = [];
        renderAiScopeBookList();
        updateAiScopeLabel();
    });
    aiScopePanel.addEventListener('click', function(e) { e.stopPropagation(); });
    document.addEventListener('click', function() {
        aiScopePanel.classList.add('hidden');
    });
    document.getElementById('btn-shutdown').addEventListener('click', function() {
        document.getElementById('shutdown-confirm-overlay').classList.add('show');
    });
    document.getElementById('btn-logs-toggle').addEventListener('click', toggleLogPanel);
    document.getElementById('close-logs').addEventListener('click', closeLogPanel);

    aiInput.addEventListener('keydown', function(e) {
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            sendAIQuestion();
        }
    });
}

// ── Font Switcher ──
var UI_STATE_FONT_KEY = 'font';

function applyFont(font) {
    // 'Scheherazade New' stays in the stack as a gap-filler so characters the
    // selected font lacks (e.g. U+FDFE/U+FDFF honorific ligatures) don't render
    // as tofu. The selected font is always tried first.
    var stack = '"' + font + '", \'Scheherazade New\', serif';
    document.documentElement.style.setProperty('--font-body', stack);
    document.documentElement.style.setProperty('--font-heading', stack);
}

function setupFontSwitcher() {
    // Restore last-picked font on load, so the choice survives a reload
    // instead of always resetting to the CSS default (Amiri). If the saved
    // value no longer matches any current <option> (e.g. a family was
    // renamed/removed since it was saved), fall back to Amiri instead of
    // leaving the dropdown showing one font while the page renders another.
    var savedFont = uiStateGet(UI_STATE_FONT_KEY, null);
    if (savedFont) {
        var matchesOption = Array.prototype.some.call(fontSelector.options, function(opt) {
            return opt.value === savedFont;
        });
        if (!matchesOption) {
            savedFont = 'Amiri';
            uiStateSet(UI_STATE_FONT_KEY, savedFont);
        }
        applyFont(savedFont);
        fontSelector.value = savedFont;
    }

    fontSelector.addEventListener('change', function(e) {
        var font = e.target.value;
        applyFont(font);
        uiStateSet(UI_STATE_FONT_KEY, font);
    });
}

// ── Tashkeel Toggle ──
// Re-renders the already-fetched slide HTML through a single cheap regex
// pass instead of walking the DOM tree node-by-node. The reader's reading
// position is preserved by remembering exactly which slide sits at the top
// of the viewport (and how far scrolled into it) *before* toggling, then
// restoring that exact spot once the same slide exists again in the
// rebuilt DOM — not by guessing from a height ratio. A ratio measured
// against `reader.scrollHeight` is only correct once the *entire* book has
// re-rendered, but slides stream in progressively in the background; the
// previous implementation read that ratio almost immediately, while only
// the first ~40 slides existed, so the restored position drifted further
// the deeper the reader had scrolled into the book — exactly the "jumps to
// another location, sometimes considerably" symptom.
function setupTashkeelToggle() {
    var btn = document.getElementById('btn-tashkeel');
    if (!btn) return;

    btn.addEventListener('click', function() {
        tashkeelVisible = !tashkeelVisible;
        btn.classList.toggle('active-toggle', !tashkeelVisible);
        btn.textContent = tashkeelVisible ? '◌ التشكيل' : '◌ بدون تشكيل';

        if (!currentSlidesData.length) return;

        var anchor = getCurrentTopSlideInfo();

        renderToken++;
        var myToken = renderToken;
        // `silent: true` tells renderAllSlides to still synchronously include
        // the anchor slide in the first chunk (so its real post-toggle
        // position is known right away) without also kicking off its own
        // animated scrollIntoView — we restore the exact pixel offset
        // ourselves immediately below instead.
        renderAllSlides(myToken, anchor ? { type: 'slide', value: anchor.slideNumber, silent: true } : null);

        if (anchor) {
            restoreScrollOffset(anchor, myToken);
        }
    });
}

// Finds the slide currently sitting at (or just above) the top of the
// visible reader area, plus how many pixels the reader has already
// scrolled into it.
//
// `offset` is SIGNED on purpose. It is normally >= 0 (scrolled into the
// slide), but at the very top of a book the first slide sits BELOW the
// reader's top edge (content padding), which is a negative offset. It used
// to be clamped to 0, so saving and restoring the top-of-book position
// nudged the reader down by the padding (0 -> 40px) instead of
// reproducing it exactly.
function getCurrentTopSlideInfo() {
    var slideEls = bookContent.querySelectorAll('.slide-page');
    if (!slideEls.length) return null;
    var readerTop = reader.getBoundingClientRect().top;
    var readerRect = reader.getBoundingClientRect();
    // Layout can already be torn down by the time this runs during a
    // pagehide/visibilitychange-triggered flush (the tab/window is being
    // closed) -- every element's getBoundingClientRect() then degenerates
    // to an identical, typically all-zero rect. The loop below walks
    // forward and keeps overwriting `best` for every slide whose top sits
    // at-or-above the reader's top; with degenerate rects that condition
    // is true for EVERY slide, so `best` silently ends up as whichever
    // slide is LAST in the NodeList -- the very last slide of the book --
    // with no relation at all to where the reader was actually scrolled.
    // A reader that's genuinely laid out and on-screen has a real,
    // non-zero rect (width/height > 0); refuse the read otherwise rather
    // than return a confidently wrong answer that then gets persisted as
    // if it were real.
    if (readerRect.width === 0 && readerRect.height === 0) return null;
    var best = slideEls[0];
    var bestOffset = readerTop - slideEls[0].getBoundingClientRect().top;
    for (var i = 0; i < slideEls.length; i++) {
        var rect = slideEls[i].getBoundingClientRect();
        if (rect.top - readerTop <= 1) {
            best = slideEls[i];
            bestOffset = readerTop - rect.top;
        } else {
            break;
        }
    }
    return { slideNumber: parseInt(best.dataset.slideNumber, 10), offset: bestOffset };
}

// Instantly (no animation) restores the reader's scroll position to the
// spot recorded by getCurrentTopSlideInfo(), once that slide exists in the
// freshly-rebuilt DOM.
//
// The target is computed from live bounding rects rather than
// el.offsetTop: offsetTop is rounded to an integer while the saved offset
// is fractional, so every save->restore cycle (i.e. every tab switch)
// drifted the reader by up to a pixel -- five switches, five pixels off.
// Rect math is the exact inverse of what getCurrentTopSlideInfo measured.
//
// onDone (optional) fires exactly once when this restore has finished or
// been abandoned (slide never appeared / superseded by a newer render) --
// used to know when it is safe to read the reader's scroll position again
// (see beginReaderRestore).
function restoreScrollOffset(anchor, token, attemptsLeft, onDone) {
    attemptsLeft = attemptsLeft === undefined ? 40 : attemptsLeft;
    if (token !== renderToken) { if (onDone) onDone(); return; } // superseded by a newer render
    var el = bookContent.querySelector('[data-slide-number="' + anchor.slideNumber + '"]');
    if (el) {
        var delta = el.getBoundingClientRect().top - reader.getBoundingClientRect().top;
        reader.scrollTop = reader.scrollTop + delta + (anchor.offset || 0);
        if (onDone) onDone();
        return;
    }
    if (attemptsLeft <= 0) { if (onDone) onDone(); return; }
    setTimeout(function() { restoreScrollOffset(anchor, token, attemptsLeft - 1, onDone); }, 20);
}

// ── Session Restoration ──
// Remembers, PER TAB, which book was open and exactly where the reader
// had scrolled to, so reloading or reopening the app resumes every tab
// at the same spot instead of always landing back on the welcome
// screen. Reuses the same "topmost visible slide + pixel offset into
// it" anchor the tashkeel toggle uses, for the same reason: it's a
// real, stable position rather than a height-ratio that drifts as
// content streams in. See the "Cross-session persistence" section
// below for how the full set of tabs is actually persisted server-side
// (saveSession only updates the ACTIVE tab's in-memory position on
// every scroll tick; it delegates the server round-trip to
// saveTabsToServer, which re-serializes every open tab).
var UI_STATE_FOCUS_MAIN_KEY = 'last_focused_book_main';

// While a tab's reader is being (re)built -- slides re-rendered and the
// saved scroll anchor still on its way back -- the reader's live scroll
// position is NOT that tab's real position (typically the top of the book).
// Any capture in that window would overwrite the good saved anchor with
// garbage, so captures are skipped until the restore reports done.
var readerRestoreSeq = 0;
var readerRestoreDone = 0;
function beginReaderRestore() { return ++readerRestoreSeq; }
function endReaderRestore(id) { if (id === readerRestoreSeq) readerRestoreDone = id; }
function isReaderRestorePending() { return readerRestoreDone !== readerRestoreSeq; }

// Reads the reader's live scroll anchor into the ACTIVE tab (in-memory
// only). Shared by saveSession (scroll-driven) and captureActiveTabState
// (right before leaving a tab, so a switch made within the scroll
// debounce window doesn't lose the last few hundred ms of scrolling).
function captureActiveTabScroll() {
    var tab = getActiveTab();
    if (tab && isScannedTab(tab)) { captureScannedScroll(tab); return; }
    if (!tab || !tab.bookId || !tab.slidesData.length) return;
    if (isReaderRestorePending()) return;
    var anchor = getCurrentTopSlideInfo();
    if (anchor) tab.scrollPos = { slideNumber: anchor.slideNumber, offset: anchor.offset };
}

// Scanned tab: remember how far down the current page the view is (see ScannedPane.getScrollAnchor).
function captureScannedScroll(tab) {
    if (!scannedViewShown || !ScannedPane || !ScannedPane.isLoaded() || scannedPageGuard) return;   // a restore is still in flight
    var a = ScannedPane.getScrollAnchor();
    if (a && a.page === tab.ocrPdfPage) tab.ocrOffset = a.frac;
}

function saveSession() {
    if (!currentBookId || !currentSlidesData.length) return;
    if (isReaderRestorePending()) return;
    var anchor = getCurrentTopSlideInfo();
    if (!anchor) return;
    // In-memory: this tab's own scrollPos, used for instant restore on
    // tab switch (switchActiveTabDOM) -- no round-trip needed for that.
    getActiveTab().scrollPos = { slideNumber: anchor.slideNumber, offset: anchor.offset };
    // Cross-session (server-persisted): the full tabs array, not just
    // this one -- see saveTabsToServer's own comment for why it
    // re-serializes everything rather than patching a single entry
    // (reading_tabs is stored as one list value, so a partial update
    // isn't meaningfully cheaper via the existing per-key uiStateSet).
    saveTabsToServer();
}

// Everything about the ACTIVE tab that lives outside its own object and
// has to be read off the live DOM: reader scroll, both trees, curtain.
// Called right before the active tab changes (tabs.js: switchToTab and
// openNewTab) so the tab being left has an up-to-date snapshot.
function captureActiveTabState() {
    captureActiveTabScroll();
    captureActiveTabTreeState();
}

// Debounced persistence trigger for changes that don't move the reader
// (tree scroll, expanding/collapsing/highlighting in either tree,
// toggling the curtain, leaving focus mode). Reader scrolling already
// saves via saveSession above.
var scheduleTabsSave = debounce(function() { saveTabsToServer(); }, 400);

// Last-chance save when the page is going away (window closed, app quit,
// tab hidden), so a change made within the debounce window still lands.
function flushTabsSave() {
    captureActiveTabScroll();
    saveTabsToServer({ keepalive: true });
}

function setupSessionRestore() {
    reader.addEventListener('scroll', debounce(saveSession, 400));
    // Each tree's own scroll + any click inside it (expand/collapse,
    // highlight, group toggle) is per-tab state now, so both feed the
    // same save path.
    [bookTree, catTree].forEach(function(root) {
        root.addEventListener('scroll', scheduleTabsSave);
        root.addEventListener('click', scheduleTabsSave);
    });
    window.addEventListener('pagehide', flushTabsSave);
    document.addEventListener('visibilitychange', function() {
        if (document.visibilityState === 'hidden') flushTabsSave();
    });
}

// ── Linked-PDF split view ──
// #btn-pdf-toggle is deliberately independent of both #reader's main-tree
// origin and the categories curtain: since both funnel into the same
// single #reader/#book-content (see loadBookContent), one scroll listener
// here already covers navigation from either pane -- no per-pane branching
// needed anywhere in this section.
var UI_STATE_PDF_PANE_WIDTH_KEY = 'pdf_pane_width';

function setupPdfToggle() {
    var btn = document.getElementById('btn-pdf-toggle');
    var pane = document.getElementById('pdf-pane');
    var splitter = document.getElementById('pdf-layout-splitter');
    if (!btn || !pane) return;

    setupPdfSplitter();

    btn.addEventListener('click', function() {
        if (!pdfLinked) return; // disabled state already prevents this, but double-guard
        pdfPaneActive = !pdfPaneActive;
        btn.classList.toggle('active-toggle', pdfPaneActive);
        pane.classList.toggle('hidden', !pdfPaneActive);
        if (splitter) splitter.classList.toggle('hidden', !pdfPaneActive);

        // Auto-shrink the sidebar to a narrower width while split view is
        // active, reusing the existing resizable-sidebar mechanism rather
        // than a new hide/show state (per the earlier design decision) --
        // restores the user's own last-dragged width when toggled off.
        if (pdfPaneActive) {
            sidebar.dataset.prevWidth = sidebar.style.width || '';
            sidebar.style.width = '220px';
            var anchor = getCurrentTopSlideInfo();
            if (anchor) syncPdfToSlide(anchor.slideNumber, true);
        } else {
            sidebar.style.width = sidebar.dataset.prevWidth || uiStateGet(UI_STATE_SIDEBAR_WIDTH_KEY, '');
            PdfPane.unload();
            pdfLastKnownPage = null;
        }
        scheduleTabsSave();   // remember open/closed across restarts
    });

    // Scroll-sync: whenever the top-of-viewport slide changes, jump the
    // PDF pane to match -- mirrors the Shamela desktop app's own
    // behavior of keeping the pair in lockstep while scrolling. Reuses
    // getCurrentTopSlideInfo(), the same function saveSession() already
    // calls, rather than tracking scroll position twice.
    reader.addEventListener('scroll', debounce(function() {
        if (!pdfPaneActive || !pdfLinked) return;
        var anchor = getCurrentTopSlideInfo();
        if (anchor) syncPdfToSlide(anchor.slideNumber, false);
    }, 150));
}

// Looks up slideNumber's printed page (via /api/books/<id>/pdf_page/<n>,
// which extracts it from that slide's own HTML -- see
// LOCAL_PAGENUMBER_SPAN_RE in app.py) and jumps the PDF pane there.
// force=true always jumps (used when the pane first opens); otherwise a
// slide with no matching page-number marker (a real, expected gap -- see
// that endpoint's docstring) just leaves the pane on its last valid page
// rather than jumping to a wrong/blank one.
function syncPdfToSlide(slideNumber, force) {
    fetch('/api/books/' + currentBookId + '/pdf_page/' + slideNumber)
        .then(function(res) { return res.json(); })
        .then(function(data) {
            if (data.status !== 'ok' || data.page === null) return;
            if (!force && data.page === pdfLastKnownPage) return;
            pdfLastKnownPage = data.page;
            scheduleTabsSave();
            if (!PdfPane.isLoaded()) {
                PdfPane.load(currentBookId, data.page).catch(function(err) {
                    console.error('PDF load failed:', err);
                });
            } else {
                PdfPane.goToPage(data.page);
            }
        })
        .catch(function(err) { console.error('pdf_page lookup failed:', err); });
}

// Called every time loadBookContent() runs (from either pane -- see its
// own comment), and also from loadRestoredTabContent's active-tab branch
// on page-load restore, so #btn-pdf-toggle's enabled state and, if split
// view is already open, the pane's content always match whichever book
// is CURRENTLY displayed rather than whatever was linked/shown
// previously. NOT called for a background/inactive tab being lazy-loaded
// -- see loadRestoredTabContent's own comment for why that path fetches
// link status separately without touching this function or any visible
// DOM.
function refreshPdfLinkStatus(bookId, restoring) {
    var btn = document.getElementById('btn-pdf-toggle');
    if (!btn) return;

    fetch('/api/books/' + bookId + '/pdf_link')
        .then(function(res) { return res.json(); })
        .then(function(data) {
            if (bookId !== currentBookId) return; // superseded by a newer navigation
            pdfLinked = !!(data.status === 'ok' && data.linked);
            btn.disabled = !pdfLinked;
            btn.title = pdfLinked ? 'عرض/إخفاء النسخة المصورة (PDF)' : 'غير متاح: لا توجد نسخة PDF مرتبطة بهذا الكتاب';

            if (pdfPaneActive) {
                if (pdfLinked && restoring) {
                    // App start: show the split view again (pane, divider, button) and reload the PDF at the saved page.
                    var savedPage = pdfLastKnownPage;
                    btn.classList.add('active-toggle');
                    document.getElementById('pdf-pane').classList.remove('hidden');
                    var restSplitter = document.getElementById('pdf-layout-splitter');
                    if (restSplitter) restSplitter.classList.remove('hidden');
                    PdfPane.unload();
                    if (savedPage) {
                        PdfPane.load(bookId, savedPage).catch(function(err) { console.error('PDF restore failed:', err); });
                    } else {
                        var restTab = getActiveTab();
                        if (restTab && restTab.scrollPos) syncPdfToSlide(restTab.scrollPos.slideNumber, true);
                    }
                } else if (pdfLinked) {
                    // Unload first: PdfPane may already hold the PREVIOUS
                    // book's PDF document loaded (isLoaded() only checks
                    // "is *some* PDF loaded", not "is it THIS book's PDF"),
                    // so without this, syncPdfToSlide below would take its
                    // goToPage() branch and just flip pages within the old
                    // document instead of switching documents entirely.
                    PdfPane.unload();
                    pdfLastKnownPage = null; // force a fresh jump for the new book
                    var anchor = getCurrentTopSlideInfo();
                    if (anchor) syncPdfToSlide(anchor.slideNumber, true);
                } else {
                    // Previous book's PDF pane must not linger showing a
                    // now-irrelevant book once navigation moves to one
                    // with no link -- close it rather than leave stale
                    // content on screen.
                    pdfPaneActive = false;
                    btn.classList.remove('active-toggle');
                    document.getElementById('pdf-pane').classList.add('hidden');
                    var pdfSplitterEl = document.getElementById('pdf-layout-splitter');
                    if (pdfSplitterEl) pdfSplitterEl.classList.add('hidden');
                    sidebar.style.width = sidebar.dataset.prevWidth || uiStateGet(UI_STATE_SIDEBAR_WIDTH_KEY, '');
                    PdfPane.unload();
                }
            }
        })
        .catch(function(err) { console.error('pdf_link status fetch failed:', err); });
}

// ── Cross-session persistence (reading_tabs) ──
// Serializes the full `tabs` array (tabs.js) into the shape stored under
// the server's reading_tabs/active_tab_index ui-state keys. Debounced by
// nothing extra here -- uiStateSet's own fetch is fire-and-forget, and
// this is only called from the same places saveSession() already was
// (scroll-driven, already throttled upstream) plus tab open/close/switch,
// which are inherently low-frequency user actions.
//
// Deliberately does NOT serialize slidesData/bookStructure (that would
// re-fetch-free a reload, but at the cost of a potentially large
// ui_state.json for a heavily-tabbed session) -- restoreTabsFromServer
// re-fetches each tab's content the same way the old single-session
// restore did, just once per tab instead of once total. See the lazy
// tab strip note in restoreTabsFromServer for why only the ACTIVE tab's
// content is fetched immediately on load.
function saveTabsToServer(opts) {
    // Capture the ACTIVE tab's current tree state before serializing --
    // captureActiveTabTreeState only normally runs when LEAVING a tab
    // (switchToTab, before activeTabIndex moves on), so the active tab's
    // own treeState in memory can otherwise be stale (not reflecting any
    // scroll/expand changes made since it was last made active). This
    // call is cheap and a no-op-safe read of the live DOM, so doing it
    // on every save (scroll-driven, tab open/close/switch) keeps the
    // persisted snapshot honest without needing a separate throttle.
    //
    // It is deliberately a NO-OP while a tab's tree restore is still in
    // flight (see captureActiveTabTreeState): switchActiveTabDOM ends
    // with a save, and that save used to read the half-restored DOM
    // straight back into the tab -- the highlighted heading and expanded
    // books only land after async fetches, so each round trip through a
    // tab stripped a little more of its saved state.
    captureActiveTabTreeState();
    // Same reasoning applies to the reader's scroll position, which this
    // function used to leave untouched -- it only ever read whatever
    // t.scrollPos already held in memory. That's stale by construction
    // for every caller that ISN'T saveSession itself: scheduleTabsSave
    // (bound to a tree click, e.g. the very click on a TOC heading that
    // just navigated the reader) fires on its own 400ms debounce, racing
    // saveSession's post-navigation update (a fetch, then a 300ms
    // scroll-settle timer -- comparable or longer than 400ms). Whichever
    // save reaches the server last would win with no ordering guarantee,
    // so a tree-click save landing after the reader-scroll save silently
    // persisted the PRE-click position, overwriting the correct one that
    // had just been saved -- reopening the app would then restore the
    // heading highlight (tree state, captured fresh above) but the wrong
    // reader page (scrollPos, captured stale). captureActiveTabScroll is
    // already a safe no-op while a navigation/restore is genuinely mid-
    // flight (isReaderRestorePending), so calling it unconditionally here
    // -- exactly like captureActiveTabTreeState just above -- removes the
    // race instead of relying on save-ordering luck.
    captureActiveTabScroll();

    var serialized = tabs.map(function(t) {
        return {
            type: t.type || 'library',
            bookId: t.bookId,
            // Scanned tabs only (ignored for library tabs): ocrPdfPage is a PDF page, never a printed one.
            ocrPdfPage: t.ocrPdfPage,
            ocrZoom: t.ocrZoom,
            ocrOffset: t.ocrOffset || 0,
            ocrTextPanel: !!t.ocrTextPanel,
            ocrHighlight: t.ocrHighlight !== false,
            ocrQuery: t.ocrQuery || null,
            slideNumber: t.scrollPos ? t.scrollPos.slideNumber : null,
            offset: t.scrollPos ? (t.scrollPos.offset || 0) : 0,
            pdfPaneActive: t.pdfPaneActive,
            pdfLastKnownPage: t.pdfLastKnownPage,
            focusState: t.focusState,
            treeState: normalizeTreeState(t.treeState),
            title: t.title,
            sidebarSearchText: t.sidebarSearchText || '',
            tocFilterText: t.tocFilterText || '',
            catFilterText: t.catFilterText || ''
            // tocPreFilterTreeState is deliberately not persisted -- see
            // its own comment in tabs.js. applyTabFilterBoxes re-derives
            // it from treeState.main (already the tab's real, unfiltered
            // tree -- see captureActiveTabTreeState) the first time this
            // tab's filter is reapplied after a reload.
        };
    });
    // activeTabIndex is captured BEFORE filtering, against the
    // unfiltered array, so it still correctly indexes into `serialized`
    // as long as any dropped (still-empty) tabs are not before it in
    // the array -- true in every real flow (a tab is only ever created
    // and immediately made active by openNewTab, so an empty tab is
    // never anything but the last one, if it exists at all). Guarded
    // with a final clamp regardless, since this is reconstructing an
    // index across a filter and that's cheap insurance against a future
    // change to tab-creation order breaking this assumption silently.
    var newActiveIndex = activeTabIndex;
    var serializedFiltered = serialized.filter(function(t, i) {
        var keep = !!t.bookId;
        if (!keep && i < newActiveIndex) newActiveIndex -= 1; // shift down to track the same (later) tab
        return keep;
    });

    // Never overwrite a saved, non-empty tab list with an empty one. The
    // last tab can't be closed (tabs.js closeTab) and nothing resets
    // bookId to null, so "no tab has a book" is never a deliberate state:
    // it only happens when this runs before the restore has put the saved
    // book back (pagehide/visibilitychange/tree click on the empty starter
    // tab), or after the restore found nothing usable (library failed to
    // load, saved ids missing). Writing [] then would erase the good
    // record for good. If the saved state was never read at all
    // (uiStateLoadedOk false), we can't know what is saved, so don't
    // write an empty list either.
    if (!serializedFiltered.length && !(opts && opts.allowEmpty)) {
        var priorTabs = uiStateGet('reading_tabs', []);
        if (!uiStateLoadedOk || (priorTabs && priorTabs.length)) return;
    }

    uiStateSet('reading_tabs', serializedFiltered, opts);
    uiStateSet('active_tab_index', Math.min(Math.max(0, newActiveIndex), Math.max(0, serializedFiltered.length - 1)), opts);
}

// Called once, after the library has loaded and the tree is rendered.
// Rebuilds the tab strip (titles only, no content fetch) from the saved
// reading_tabs list, then loads only the previously-ACTIVE tab's content
// immediately -- the rest lazy-load the first time the user clicks over
// to them (team decision), exactly like a freshly-opened tab does via
// openBook's newTab branch, just skipping the "create a new tab" part
// since these tab slots already exist from the saved list.
//
// The legacy last_focused_book_main/cat fallback (for a user's first
// load right after this feature ships, before reading_tabs has ever
// been written) is NOT handled inside this function -- it lives in the
// DOMContentLoaded handler itself, which calls restoreFocusMode() only
// when this function returns having found nothing to restore. See that
// handler's own comment.
function restoreTabsFromServer() {
    var saved = uiStateGet('reading_tabs', []);
    if (!saved || !saved.length) return;

    // loadBooks swallows its own errors and can leave `books` as a non-array
    // (e.g. an error payload). Bail out without touching the saved record
    // rather than throwing in the forEach below.
    if (!Array.isArray(books)) {
        console.error('restoreTabsFromServer: library not loaded, leaving saved tabs untouched');
        return;
    }

    // Filter out any book that's been removed/renamed since the last
    // session, same check restoreLastSession always did.
    var existingIds = {};
    books.forEach(function(b) { existingIds[b.id] = true; });
    // A scanned tab's id lives in the OCR database's reserved range, not in `books`: it is kept as saved, and the
    // reader reports a document that no longer exists when the tab loads (see activateScannedTab).
    saved = saved.filter(function(s) { return s.bookId && (s.type === 'scanned' ? typeof s.bookId === 'number' : existingIds[s.bookId]); });
    if (!saved.length) {
        // setupCatCurtain deferred to the saved tabs for the curtain's
        // state; none survived, so fall back to the last global value.
        applyGlobalCurtainFallback();
        return;
    }

    var savedActiveIndex = uiStateGet('active_tab_index', 0);
    if (savedActiveIndex < 0 || savedActiveIndex >= saved.length) savedActiveIndex = 0;

    // Replace the single empty starter tab (tabs.js's initial state)
    // with one empty-shell tab per saved entry, carrying over everything
    // EXCEPT slidesData/bookStructure (not persisted -- see
    // saveTabsToServer's comment), which get fetched below only for the
    // active one.
    tabs = saved.map(function(s) {
        var t = makeEmptyTab();
        t.type = (s.type === 'scanned') ? 'scanned' : 'library';
        if (t.type === 'scanned') {
            t.ocrPdfPage = s.ocrPdfPage || null;
            t.ocrZoom = s.ocrZoom || 1;
            t.ocrOffset = s.ocrOffset || 0;
            t.ocrTextPanel = !!s.ocrTextPanel;
            t.ocrHighlight = s.ocrHighlight !== false;
            t.ocrQuery = s.ocrQuery || null;
        }
        t.bookId = s.bookId;
        t.scrollPos = (s.slideNumber != null) ? { slideNumber: s.slideNumber, offset: s.offset || 0 } : null;
        t.pdfPaneActive = (t.type === 'scanned') ? false : !!s.pdfPaneActive;
        t.pdfLinked = false; // recomputed by refreshPdfLinkStatus() when this tab actually loads
        t.pdfLastKnownPage = s.pdfLastKnownPage || null;
        t.focusState = s.focusState || null;
        t.treeState = trimTreeStateForNewSession(s.treeState);
        t.title = s.title || null;
        t.sidebarSearchText = s.sidebarSearchText || '';
        t.tocFilterText = s.tocFilterText || '';
        t.tocPreFilterTreeState = null; // re-derived on first reapply, see saveTabsToServer's comment
        t.catFilterText = s.catFilterText || '';
        return t;
    });
    activeTabIndex = savedActiveIndex;
    renderTabStrip();

    var activeTab = tabs[activeTabIndex];
    // Trees, curtain and focus mode for the visible tab don't depend on
    // the reader's content fetch, so restore them right away, exactly as
    // a live tab switch does (restoreActiveTabTreeState is the single
    // implementation of "this tab's sidebar state" for both).
    var treeRestore = restoreActiveTabTreeState();
    loadRestoredTabContent(activeTab, activeTabIndex);
    // Persist the trimmed sidebar state so ui_state.json stops carrying
    // the old session's long list of expanded books. saveTabsToServer is
    // itself safe while a restore is in flight (capture is a no-op then).
    if (treeRestore && treeRestore.then) {
        treeRestore.then(function() { saveTabsToServer(); });
    }
}

// New-session trim: a fresh app start restores only the expanded book that
// was being read (per tab, per tree) plus the group(s) that contain it,
// instead of re-fetching every TOC that was ever expanded -- thousands of
// simultaneous /structure requests hung the startup. In-session browsing
// is untouched: this runs once, on the saved snapshots, before any tab is
// restored (so lazily-loaded background tabs get the trimmed state too).
// `trimGroups` tells restoreTreeState to work out the containing groups
// from the live DOM (labels alone can't say which group holds the book).
function trimTreeStateForNewSession(rawState) {
    var ts = normalizeTreeState(rawState);
    if (!ts) return null;
    function trimSnap(snap) {
        if (!snap) return snap;
        var ids = snap.expandedBookIds || [];
        var keep = ids.filter(function(id) { return snap.activeBookId != null && String(id) === String(snap.activeBookId); }).slice(0, 1);
        var out = {};
        Object.keys(snap).forEach(function(k) { out[k] = snap[k]; });
        out.expandedBookIds = keep;
        out.trimGroups = true;
        return out;
    }
    ts.main = trimSnap(ts.main);
    ts.cat = trimSnap(ts.cat);
    return ts;
}

// Shared by restoreTabsFromServer (initial page load) and the tab
// strip's lazy-load-on-click path (tabs.js renderTabStrip's click
// handler calls this via loadTabContentIfNeeded when a not-yet-loaded
// restored tab is clicked). Fetches this tab's slides, renders them,
// lands on the saved scroll position, and restores its focus-mode/PDF
// state -- the full "as if it were the only reader pane" restore, same
// contract as switchActiveTabDOM, but for a tab with no slidesData yet.
function loadRestoredTabContent(tab, tabIndex) {
    // A scanned tab has no slides to fetch: its viewer loads when the tab is on screen (activateScannedTab).
    if (tab && isScannedTab(tab)) {
        if (tabIndex === activeTabIndex) activateScannedTab(tab);
        return;
    }
    if (!tab || tab.slidesData.length) return; // already loaded, nothing to do
    var wasActive = (tabIndex === activeTabIndex);
    if (wasActive) {
        welcome.classList.add('hidden');
        bookContent.classList.remove('hidden');
        bookContent.innerHTML = '<div class="loading-msg">جارٍ استرجاع آخر موضع قراءة...</div>';
    }

    var bookId = tab.bookId;
    if (wasActive) {
        // refreshPdfLinkStatus touches #btn-pdf-toggle/#pdf-pane directly
        // and gates its work on `bookId === currentBookId` (i.e. "is this
        // still the active tab by the time the fetch resolves") -- both
        // assumptions are only valid when this tab IS the active one.
        refreshPdfLinkStatus(bookId, true);
    } else {
        // Background/lazy tab: fetch link status WITHOUT touching any
        // visible DOM (this tab isn't shown yet) -- just record it on
        // the tab object so it's correct whenever the user does switch
        // to it (switchActiveTabDOM reads tab.pdfLinked directly).
        fetch('/api/books/' + bookId + '/pdf_link')
            .then(function(res) { return res.json(); })
            .then(function(data) {
                tab.pdfLinked = !!(data.status === 'ok' && data.linked);
            })
            .catch(function(err) { console.error('pdf_link status fetch failed (background tab):', err); });
    }

    tab.renderToken++;
    var myToken = tab.renderToken;

    fetch('/api/books/' + bookId + '/content')
        .then(function(res) { return res.json(); })
        .then(function(slides) {
            if (myToken !== tab.renderToken) return; // superseded (tab closed/re-navigated while this was in flight)
            tab.slidesData = slides || [];
            if (tabIndex !== activeTabIndex) {
                // The user switched tabs again before this fetch
                // resolved (e.g. clicked tab A, then tab B before A's
                // content arrived). Data is now cached on tab -- just
                // leave it there; whenever the user switches back to
                // this tab, switchActiveTabDOM will find slidesData
                // already populated and render instantly, no refetch.
                return;
            }
            var anchor = tab.scrollPos;
            var readerRestoreId = beginReaderRestore();
            renderAllSlides(myToken, anchor ? { type: 'slide', value: anchor.slideNumber, silent: true } : null);
            if (anchor) {
                restoreScrollOffset(anchor, myToken, undefined, function() { endReaderRestore(readerRestoreId); });
            } else {
                endReaderRestore(readerRestoreId);
            }
            // PDF-pane restore: only needed here for a BACKGROUND tab.
            // For the active-tab case, refreshPdfLinkStatus (called
            // above) already restores the PDF pane itself once its own
            // fetch resolves (it checks tab.pdfPaneActive internally) --
            // redoing it here too would risk a double-load race, since
            // these two fetches (content vs pdf_link) resolve
            // independently. A background tab has no such auto-restore
            // (its pdf_link fetch above only sets tab.pdfLinked, it
            // doesn't touch the PDF pane, since that tab isn't visible),
            // so switchActiveTabDOM is what will actually load its PDF
            // pane later, when/if the user switches to it -- nothing
            // needs to happen here for that case either.
            // Focus mode, tree state and the curtain are NOT restored
            // here any more. They don't depend on this fetch, and doing
            // them here (after it resolved) left a window in which saves
            // captured the previous tab's tree into this one. Whoever
            // made this tab active -- restoreTabsFromServer on page
            // load, switchActiveTabDOM on a click -- already called
            // restoreActiveTabTreeState() up front.
            renderTabStrip();
        })
        .catch(function(err) {
            console.error('Failed to restore tab content for book ' + bookId + ':', err);
        });
}



function stripTashkeel(html) {
    return html.replace(TASHKEEL_REGEX, '');
}

function buildSlideHtml(slide) {
    var html = tashkeelVisible ? slide.html : stripTashkeel(slide.html);
    return '<div class="slide-page" data-slide-number="' + slide.number + '">' + html + '</div>';
}

// ═══════════════════════════════════════════════════════════════
//  CROSSWALK: clickable citation spans in the library reader (Step 5,
//  crossref_remaining_plan.md)
// ═══════════════════════════════════════════════════════════════
// crosswalk.db offsets for library_slide sources are computed against
// slides.plain_text, NOT slides.html_content — so they can't be applied
// as raw character positions into the rendered HTML. The backend lookup
// route (/api/crosswalk/for_slide/<id>) already does that plain_text
// slicing server-side and hands back the actual matched SUBSTRING TEXT.
// This code takes that substring and locates it inside the already-
// rendered slide HTML using a DOM TreeWalker over text nodes (same
// technique qp.js's qpHighlightTextNode() uses for search highlighting),
// wrapping the first matching occurrence in a clickable span. Only ever
// runs when crosswalkEnabled is true — this whole section is a no-op,
// not even a function call, when the toggle is off.

// Finds the first occurrence of `matchText` inside `el`'s text nodes and
// wraps it in a `<span class="xref-ayah|xref-hadith">`, carrying the
// data attributes the click handler needs. Skips text already inside an
// existing xref span (data attrs would collide / double-wrap on a
// re-render). Returns true if a wrap was made.
// Mirrors build_crosswalk.py's _DROP_RE / _CHAR_MAP exactly (drop set:
// tashkeel/tatweel/zero-width/directional marks/digits/braces; char
// substitutions: alef variants -> ا, taa marbuta -> ه, alef maqsura -> ي).
// Category A fix: the previous version only handled core tashkeel marks,
// narrower than the backend's actual normalization -- which meant the
// two sides could still disagree on cases beyond the tashkeel toggle
// (e.g. an alef-hamza variant spelled differently between the matched
// text and the displayed HTML). Normalizing BOTH sides through this
// same superset, with a position map back to the raw string, makes
// wrapXrefMatch robust to any of these differences at once, not just
// tashkeel visibility.
var XREF_DROP_RE = /[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06DC\u06DF-\u06E8\u06EA-\u06ED\u08D4-\u08E1\u08E3-\u08FF\u0640\u200B-\u200F\u202A-\u202E\uFEFF0-9\u0660-\u0669{}]/;
var XREF_CHAR_MAP = {
    '\u0622': '\u0627', '\u0623': '\u0627', '\u0625': '\u0627',
    '\u0629': '\u0647',
    '\u0649': '\u064A',
};

function xrefNormalizeWithMap(s) {
    // Returns [normalized, map] where map[i] is the index in the
    // ORIGINAL string s that normalized[i] came from -- lets a match
    // found in normalized space be sliced back out of the raw string.
    var out = '';
    var map = [];
    for (var i = 0; i < s.length; i++) {
        var ch = s[i];
        if (XREF_DROP_RE.test(ch)) continue;
        out += (XREF_CHAR_MAP[ch] || ch);
        map.push(i);
    }
    return [out, map];
}

function wrapXrefMatch(el, matchText, match) {
    if (!matchText) return false;
    var normMatch = xrefNormalizeWithMap(matchText)[0];
    if (!normMatch) return false;

    var walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
        acceptNode: function(node) {
            return node.parentNode && node.parentNode.closest &&
                node.parentNode.closest('.xref-ayah, .xref-hadith')
                ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
        }
    });
    var node;
    while ((node = walker.nextNode())) {
        var text = node.nodeValue;
        var normResult = xrefNormalizeWithMap(text);
        var normText = normResult[0], map = normResult[1];
        var normIdx = normText.indexOf(normMatch);
        if (normIdx === -1) continue;

        // Map the normalized-space match back to real indices in the
        // raw node text, so the wrapped span keeps its original
        // (un-normalized, e.g. tashkeel-included-or-not as actually
        // displayed) characters intact rather than substituting the
        // normalized form.
        var rawStart = map[normIdx];
        var rawEndExclusive = (normIdx + normMatch.length < map.length)
            ? map[normIdx + normMatch.length]
            : text.length;
        var rawMatchText = text.slice(rawStart, rawEndExclusive);

        var isAyah = match.target_type === 0;
        var span = document.createElement('span');
        span.className = isAyah ? 'xref-ayah' : 'xref-hadith';
        if (match.tier) span.classList.add('xref-tier-' + match.tier);
        span.textContent = rawMatchText;
        if (isAyah) {
            span.setAttribute('data-surah', match.target_id);
            span.setAttribute('data-ayah', match.target_id2);
        } else {
            span.setAttribute('data-hadith-group-id', match.target_id);
            // target_id2 = the specific narration that matched (may be null on older rows)
            if (match.target_id2) span.setAttribute('data-hadith-id', match.target_id2);
        }

        var frag = document.createDocumentFragment();
        frag.appendChild(document.createTextNode(text.slice(0, rawStart)));
        frag.appendChild(span);
        frag.appendChild(document.createTextNode(text.slice(rawEndExclusive)));
        node.parentNode.replaceChild(frag, node);
        return true;
    }
    return false;
}

function xrefSpanClickHandler(e) {
    var span = e.target.closest('.xref-ayah, .xref-hadith');
    if (!span) return;
    e.preventDefault();
    if (span.classList.contains('xref-ayah')) {
        var surah = parseInt(span.getAttribute('data-surah'), 10);
        var ayah = parseInt(span.getAttribute('data-ayah'), 10);
        // Land in the isolated 'xref' pseudo-mode rather than whatever
        // search tab the Qur'an overlay was last left on — see
        // QP_XREF_MODE's comment in qp.js.
        if (typeof QP_XREF_MODE !== 'undefined') qpState.mode = QP_XREF_MODE;
        qpOpenOverlay();
        qpPushAyahDetail(surah, ayah);
    } else {
        var groupId = parseInt(span.getAttribute('data-hadith-group-id'), 10);
        // Same isolation on the Hadith side — see HK_XREF_MODE above.
        hkMode = HK_XREF_MODE;
        openHkOverlay();
        var focusId = parseInt(span.getAttribute('data-hadith-id'), 10);
        hkPushDetail('group', groupId, isNaN(focusId) ? null : focusId);
    }
}
// Delegated once on bookContent rather than per-span, since spans are
// created/replaced continuously as chunks render and re-render (tashkeel
// toggle rebuilds every slide's HTML from scratch).
if (typeof bookContent !== 'undefined' && bookContent) {
    bookContent.addEventListener('click', xrefSpanClickHandler);
}

// ═══════════════════════════════════════════════════════════════
//  Step 7 (crossref_remaining_plan.md): hover-balloon translation popover
// ═══════════════════════════════════════════════════════════════
// ONLY for .xref-ayah spans inside the library reader (never .xref-hadith,
// never inside Quran Pedia/Hadith modules themselves — this section only
// ever touches bookContent). 2-second intentional-hover delay: an ordinary
// passing mouse-over never shows anything, since mouseleave-before-timeout
// just clears the pending timer with no popover ever created. Click always
// wins — xrefSpanClickHandler (above) hides the popover before navigating.
//
// Delegated via mouseover/mouseout (not mouseenter/mouseleave, which don't
// bubble) on bookContent, same rationale as the click handler: spans are
// destroyed/recreated on every re-render, so per-span listeners would need
// constant re-attachment. relatedTarget is checked to fire only on a real
// boundary crossing into/out of a span, not on every internal move.
var xrefHoverTimer = null;
var xrefHoverPopoverEl = null;

function xrefGetHoverPopover() {
    if (xrefHoverPopoverEl) return xrefHoverPopoverEl;
    // Created dynamically (not a static element in index.html) since this
    // popover is a new, library-reader-only element this step introduces.
    var pop = document.createElement('div');
    pop.className = 'xref-hover-popover';
    document.body.appendChild(pop);
    xrefHoverPopoverEl = pop;
    return pop;
}

function xrefHideHoverPopover() {
    if (xrefHoverTimer) { clearTimeout(xrefHoverTimer); xrefHoverTimer = null; }
    if (xrefHoverPopoverEl) xrefHoverPopoverEl.classList.remove('show');
}

function xrefShowHoverPopover(span) {
    var surah = parseInt(span.getAttribute('data-surah'), 10);
    var ayah = parseInt(span.getAttribute('data-ayah'), 10);
    fetch('/api/qp/ayah/' + surah + '/' + ayah + '/translations')
        .then(function(res) { return res.ok ? res.json() : []; })
        .then(function(list) {
            // the timer already fired and set the popover up to show for
            // THIS span; if the mouse has since left (span no longer
            // .xref-hover-pending) don't show a popover for a span the
            // user isn't even over anymore
            if (!span.classList.contains('xref-hover-pending')) return;
            span.classList.remove('xref-hover-pending');

            var sahih = (list || []).find(function(t) { return t.translation_id === 'en.sahih'; });
            if (!sahih) return;

            var pop = xrefGetHoverPopover();
            pop.textContent = sahih.text;
            var rect = span.getBoundingClientRect();
            pop.style.top = (window.scrollY + rect.bottom + 4) + 'px';
            pop.style.left = Math.max(8, rect.left) + 'px';
            pop.classList.add('show');
        })
        .catch(function(err) { console.error('translation fetch failed for hover popover:', err); });
}

if (typeof bookContent !== 'undefined' && bookContent) {
    bookContent.addEventListener('mouseover', function(e) {
        var span = e.target.closest('.xref-ayah');
        if (!span || !bookContent.contains(span)) return;
        // ignore moves within the same span (e.g. entering a child node)
        if (e.relatedTarget && span.contains(e.relatedTarget)) return;
        if (xrefHoverTimer) clearTimeout(xrefHoverTimer);
        span.classList.add('xref-hover-pending');
        xrefHoverTimer = setTimeout(function() {
            xrefHoverTimer = null;
            xrefShowHoverPopover(span);
        }, 2000);
    });

    bookContent.addEventListener('mouseout', function(e) {
        var span = e.target.closest('.xref-ayah');
        if (!span) return;
        // still moving within the same span — not a real exit
        if (e.relatedTarget && span.contains(e.relatedTarget)) return;
        span.classList.remove('xref-hover-pending');
        xrefHideHoverPopover();
    });

    // Click always wins over hover: closes the popover immediately, then
    // xrefSpanClickHandler (registered separately above) proceeds with
    // its own normal navigation on the same click event.
    bookContent.addEventListener('click', function(e) {
        if (e.target.closest('.xref-ayah, .xref-hadith')) xrefHideHoverPopover();
    });
}

// Batch-applies crosswalk lookups to every slide in one just-rendered
// chunk, using ONE fetch to /api/crosswalk/for_slides for the whole
// chunk instead of one fetch (and one fresh backend SQLite connection)
// per slide. Mirrors the existing progressive-chunk rendering
// (renderAllSlides/appendRemainingChunks). `slides` here is the array of
// slide objects (each {number, html, id} — see /api/books/<id>/content)
// for the chunk just inserted, NOT slide numbers, since crosswalk.db's
// source_id is slides.id (the real primary key), not slide_number (a
// per-book position that repeats across books).
//
// Bug fix (perf): the previous one-fetch-per-slide version could queue
// dozens of simultaneous requests on a busy page, all competing for the
// browser's limited per-origin connection pool — which also delayed
// unrelated fetches (e.g. opening the Quran Pedia/Hadith modal) queued
// behind them. Batching per chunk collapses that to one request.
function applyXrefToChunk(slides, token, targetTab) {
    if (targetTab === undefined) targetTab = getActiveTab();
    if (!crosswalkEnabled) return;
    var idToEl = {};
    var ids = [];
    slides.forEach(function(slide) {
        if (slide.id === undefined || slide.id === null) return;
        var slideEl = bookContent.querySelector('[data-slide-number="' + slide.number + '"]');
        if (slideEl) { idToEl[slide.id] = slideEl; ids.push(slide.id); }
    });
    if (!ids.length) return;

    fetch('/api/crosswalk/for_slides?ids=' + ids.join(','))
        .then(function(res) { return res.ok ? res.json() : {}; })
        .then(function(byId) {
            if (token !== targetTab.renderToken) return; // stale — a new render pass superseded this one
            Object.keys(byId || {}).forEach(function(idStr) {
                var slideEl = idToEl[idStr];
                if (!slideEl || !slideEl.isConnected) return;
                (byId[idStr] || []).forEach(function(m) {
                    wrapXrefMatch(slideEl, m.text, m);
                });
            });
        })
        .catch(function(err) { console.error('batch crosswalk fetch failed for chunk:', err); });
}

// Step 6 (crossref_remaining_plan.md): ayah citations found inside a
// hadith's own nass (/api/crosswalk/for_hadith/<id>, source_type=2 —
// resolved by build_hadith_ayas_links.py). Targets the .hk-nass element
// specifically, since hkRenderGroup() also produces a .hk-nass block but
// for the AGGREGATED meaning-group text, which is not what for_hadith
// looks up (source_type=2 is the per-book raw hadith, not the group) —
// this only ever runs for entry.type === 'hadith', never 'group'.
function applyXrefToHadithNass(entry) {
    if (!crosswalkEnabled) return;
    if (entry.id === undefined || entry.id === null) return;
    var nassEl = hkDetailBody.querySelector('.hk-nass');
    if (!nassEl) return;

    fetch('/api/crosswalk/for_hadith/' + entry.id)
        .then(function(res) { return res.ok ? res.json() : []; })
        .then(function(matches) {
            // stale guard: bail if the user has since navigated to a
            // different detail entry while this fetch was in flight
            var stack = hkDetailStacks[hkMode];
            if (stack[stack.length - 1] !== entry) return;
            if (!nassEl.isConnected) return;
            (matches || []).forEach(function(m) {
                wrapXrefMatch(nassEl, m.text, m);
            });
        })
        .catch(function(err) { console.error('crosswalk fetch failed for hadith ' + entry.id + ':', err); });
}

// ── Library Loading ──
function loadBooks() {
    return fetchJsonPersistent('/api/books')
        .then(function(data) {
            books = data;
            renderBookTree();
        })
        .catch(function(err) {
            console.error('Failed to load books:', err);
            bookTree.innerHTML = '<div class="empty-msg">تعذر تحميل المكتبة. تأكد من تشغيل الخادم.</div>';
        });
}

// ═══════════════════════════════════════════════════════════════
//  LIBRARY WRITE LOCK (frontend half — see app.py's _library_write_lock)
// ═══════════════════════════════════════════════════════════════
// Mirrors the backend lock on the UI side: while ANY of the seven
// library-writing operations is running, all seven controls grey out
// together, rather than letting the user fire off a second one that the
// backend will just reject with a 409. Covers both the three static
// top-bar buttons AND the three per-book action rows (which can exist in
// multiple copies at once, one per expanded book panel — hence
// querySelectorAll + re-querying live each call rather than caching
// references, since new panels can render after this file first loads).
var libraryOpsBusy = false; // remembered so per-book rows rendered mid-lock start greyed out
function setLibraryOpsBusy(busy) {
    libraryOpsBusy = !!busy;
    ['btn-refresh', 'btn-embed', 'btn-import-toc-all'].forEach(function(id) {
        var el = document.getElementById(id);
        if (el) el.disabled = busy;
    });
    document.querySelectorAll(
        '[data-action="import-shamela"], [data-action="import-local"], [data-action="link-toc"]'
    ).forEach(function(el) {
        el.classList.toggle('action-disabled', busy);
    });
}

// On page load: if a library-write operation (most plausibly the
// background bulk TOC import — see resumeImportTocAllIfRunning, which
// already handles that one specifically and also calls setLibraryOpsBusy)
// is still running server-side from an earlier session, reflect that
// immediately instead of the buttons looking idle while the backend would
// actually reject a click with 409.
function syncLibraryWriteLockUI() {
    fetch('/api/library_write_lock_status')
        .then(function(res) { return res.json(); })
        .then(function(data) { setLibraryOpsBusy(!!data.busy); })
        .catch(function(err) { console.error('Library lock status check failed:', err); });
}

// ── Cross-reference rebuild after a Refresh ──
// When /api/refresh reports crosswalk === 'started', the backend is now
// running the three crosswalk passes in the background (it holds the library
// write lock for them). The Refresh report is held back until they finish, so
// ONE modal shows both the Refresh numbers and the cross-reference result.
// Progress goes to the shared job toast; the library-write controls stay
// disabled until the job ends (see the .finally in refreshLibrary).
var crosswalkJobWaiting = false;

// Crosswalk step summaries arrive from the backend as the last "[OK] ..." line
// printed by each build script (app.py -> _run_crosswalk_job), i.e. free
// English text. Dropping that verbatim into an Arabic (RTL) line lets the bidi
// algorithm shuffle its punctuation and trailing "min". So the known summaries
// are parsed into Arabic sentences here, and anything else (e.g. the log tail of
// a failed pass) is shown raw but isolated. The alert modal renders through
// textContent, so isolation uses Unicode isolate characters, not <bdi>.
var BIDI_LRI = '\u2066';   // left-to-right isolate
var BIDI_FSI = '\u2068';   // first-strong isolate
var BIDI_PDI = '\u2069';   // pop directional isolate

function crosswalkNum(digits) {
    return BIDI_LRI + Number(digits).toLocaleString('en-US') + BIDI_PDI;
}

function crosswalkMinutes(mins) {
    return mins ? ' (خلال ' + BIDI_LRI + mins + BIDI_PDI + ' دقيقة)' : '';
}

// Digits followed by a singular noun ("23,673 إحالة") read correctly only when
// the count is non-zero and ends in 00 or 11-99; zero and counts ending in
// 01-10 need a different noun form, so those fall back to a neutral
// "label: number" wording.
function crosswalkSingularOK(digits) {
    var n = Number(digits);
    if (n === 0) return false;
    var r = n % 100;
    return r === 0 || r >= 11;
}

var CROSSWALK_SUMMARY_PARSERS = [
    {   // incremental run (all three scripts) -> "[OK] No new slides. N stale row(s) removed."
        re: /No new slides\.\s*(\d+)\s+stale row\(s\) removed(?:\s+in\s+([\d.]+)\s*min)?/i,
        text: function(m) {
            return 'لا توجد شرائح جديدة؛ الصفوف القديمة المحذوفة: ' + crosswalkNum(m[1]) +
                crosswalkMinutes(m[2]);
        }
    },
    {   // build_crosswalk.py -> "[OK] Done. N ayah citation(s) recorded across S slides[ in M min]."
        re: /(\d+)\s+ayah citation\(s\) recorded across\s+(\d+)\s+slides?(?:\s+in\s+([\d.]+)\s*min)?/i,
        text: function(m) {
            var tail = crosswalkMinutes(m[3]);
            if (crosswalkSingularOK(m[1]) && crosswalkSingularOK(m[2])) {
                return 'تم تسجيل ' + crosswalkNum(m[1]) + ' إحالة قرآنية ضمن ' +
                    crosswalkNum(m[2]) + ' شريحة' + tail;
            }
            return 'الإحالات القرآنية المسجَّلة: ' + crosswalkNum(m[1]) +
                '، وعدد الشرائح: ' + crosswalkNum(m[2]) + tail;
        }
    },
    {   // build_library_hadith_crosswalk.py -> "[OK] N hadith citation(s) recorded across S slides[ in M min]."
        re: /(\d+)\s+hadith citation\(s\) recorded across\s+(\d+)\s+slides?(?:\s+in\s+([\d.]+)\s*min)?/i,
        text: function(m) {
            var tail = crosswalkMinutes(m[3]);
            if (crosswalkSingularOK(m[1]) && crosswalkSingularOK(m[2])) {
                return 'تم تسجيل ' + crosswalkNum(m[1]) + ' إحالة حديثية ضمن ' +
                    crosswalkNum(m[2]) + ' شريحة' + tail;
            }
            return 'الإحالات الحديثية المسجَّلة: ' + crosswalkNum(m[1]) +
                '، وعدد الشرائح: ' + crosswalkNum(m[2]) + tail;
        }
    },
    {   // build_quoted_phrases.py -> "[OK] V verse row(s) and H hadith row(s) recorded[ in M min]."
        re: /(\d+)\s+verse row\(s\) and\s+(\d+)\s+hadith row\(s\) recorded(?:\s+in\s+([\d.]+)\s*min)?/i,
        text: function(m) {
            // "من صفوف ..." keeps the wording valid for any count.
            return 'تم تسجيل ' + crosswalkNum(m[1]) + ' من صفوف الآيات و' +
                crosswalkNum(m[2]) + ' من صفوف الأحاديث' + crosswalkMinutes(m[3]);
        }
    }
];

function formatCrosswalkSummary(summary) {
    if (!summary) return '';
    for (var i = 0; i < CROSSWALK_SUMMARY_PARSERS.length; i++) {
        var m = CROSSWALK_SUMMARY_PARSERS[i].re.exec(summary);
        if (m) return CROSSWALK_SUMMARY_PARSERS[i].text(m);
    }
    return BIDI_FSI + summary + BIDI_PDI;
}

function describeCrosswalkJob(s) {
    if (!s) return 'تعذرت متابعة حالة تحديث الإحالات المرجعية — راجع نافذة التشغيل.';
    var lines = ['الإحالات المرجعية:'];
    (s.steps || []).forEach(function(st) {
        var mark = st.status === 'ok' ? '✓' : (st.status === 'failed' ? '✗' : '—');
        var line = mark + ' ' + st.label;
        if (st.status === 'skipped') line += ' (لم يُنفَّذ)';
        else if (st.summary) line += ': ' + formatCrosswalkSummary(st.summary);
        lines.push(line);
    });
    if (s.status === 'error' && s.error) lines.push(s.error);
    return lines.join('\n');
}

function waitForCrosswalkJob(refreshMsg, tailMsg) {
    crosswalkJobWaiting = true;
    showJobToast('جارٍ تحديث الإحالات المرجعية...');
    var failures = 0;

    function finish(s) {
        crosswalkJobWaiting = false;
        hideJobToast();
        document.getElementById('btn-refresh').disabled = false;
        document.getElementById('btn-embed').disabled = false;
        setLibraryOpsBusy(false);
        var failed = !s || s.status === 'error';
        showAppAlert(refreshMsg + '\n\n' + describeCrosswalkJob(s) + (tailMsg || ''), { isError: failed });
    }

    function poll() {
        fetch('/api/crosswalk/build_status')
            .then(function(res) { return res.json(); })
            .then(function(s) {
                failures = 0;
                if (!s.running) { finish(s); return; }
                var steps = s.steps || [];
                var idx = -1;
                steps.forEach(function(st, i) { if (idx < 0 && st.status === 'running') idx = i; });
                if (idx >= 0) {
                    showJobToast('جارٍ تحديث الإحالات المرجعية (' + (idx + 1) + '/' + steps.length + '): ' + steps[idx].label);
                }
                setTimeout(poll, 1000);
            })
            .catch(function(err) {
                console.error('Crosswalk status poll failed:', err);
                failures++;
                if (failures >= 5) { finish(null); return; }
                setTimeout(poll, 2000);
            });
    }
    poll();
}

function refreshLibrary() {
    var btn = document.getElementById('btn-refresh');
    var btnEmbed = document.getElementById('btn-embed');
    btn.disabled = true;
    btnEmbed.disabled = true;
    setLibraryOpsBusy(true);
    btn.classList.add('active-toggle');
    btn.innerHTML = '<span class="spinner"></span> جارٍ التحديث...';

    fetch('/api/refresh', { method: 'POST' })
        .then(function(res) { return res.json(); })
        .then(function(data) {
            if (data.status === 'error') {
                showAppAlert('حدث خطأ أثناء تحديث المكتبة:\n' + data.message, { isError: true });
                return;
            }
            if (data.missing_dir) {
                showAppAlert('لم يتم العثور على مجلد "books" بجانب البرنامج. أضف كتبك إليه ثم أعد التحديث.', { isError: true });
                return;
            }
            loadBooks();
            invalidateCatTree();
            var msg = 'تم تحديث المكتبة (' + data.total + ' ملف).\n' +
                'جديد: ' + data.added + '   معدَّل: ' + data.updated +
                '   بلا تغيير: ' + data.unchanged + '   محذوف: ' + data.removed;
            if (data.errors > 0) msg += '\nتعذرت معالجة ' + data.errors + ' ملف(ات) — راجع نافذة التشغيل لتفاصيل الخطأ.';
            if (data.toc_files_removed > 0) {
                msg += '\nتم حذف ' + data.toc_files_removed + ' ملف(ات) فهرس محلي كانت بلا كتاب مرتبط بها.';
            }
            var embedHint = '';
            if (data.added > 0 || data.updated > 0) {
                embedHint = '\n\nتلميح: إن أردت بناء التمثيلات الدلالية للكتب المضافة أو المعدَّلة، اضغط زر "تمثيلات".';
            }
            if (data.crosswalk === 'started') {
                waitForCrosswalkJob(msg, embedHint);
            } else {
                showAppAlert(msg + embedHint);
            }
        })
        .catch(function(err) {
            console.error('Refresh error:', err);
            showAppAlert('تعذر الاتصال بالخادم. تأكد من تشغيله.', { isError: true });
        })
        .finally(function() {
            // While the cross-reference job started by this refresh is still
            // running, keep every library-write control disabled;
            // waitForCrosswalkJob() re-enables them when it ends.
            if (!crosswalkJobWaiting) {
                btn.disabled = false;
                btnEmbed.disabled = false;
                setLibraryOpsBusy(false);
            }
            btn.classList.remove('active-toggle');
            btn.textContent = 'تحديث المكتبة';
        });
}


// ── Embeddings (⚡ تمثيلات) — pausable/resumable background job ──
// The button itself doubles as the pause control: a click while it's
// idle starts the run; a click while it's running (dataset.state ===
// 'running') pauses it in place; a click while paused resumes it. This
// mirrors the التصنيفات bulk-TOC-import stop/resume pattern, except
// "stop" here is reframed as "pause" because resuming is free — see
// _run_embedding_job's docstring in app.py.
var embedPollInterval = null;
var embedCancelRequested = false; // set by cancelEmbedding(); cleared when the run ends or restarts

function onEmbedButtonClick(e) {
    var btn = document.getElementById('btn-embed');
    var state = btn.dataset.state || 'idle';
    if (e && e.shiftKey) {
        startLibraryReembed(state);
        return;
    }
    if (state === 'running') {
        pauseEmbedding();
    } else {
        // 'idle' or 'paused' — both resume via the same /start call, which
        // naturally continues from wherever the missing-embeddings query
        // says work is still needed.
        startEmbedding();
    }
}

// ── Library-wide re-embedding (Shift+click on ⚡ تمثيلات) ──
// Two confirmation steps, with a one-slide test of the configured model in between. Nothing is deleted
// server-side until the second confirmation; then /api/embed/rebuild/start clears every embedding and runs
// the normal job (same button state, toast, pause/stop and result report as a normal run).
function startLibraryReembed(state) {
    if (state !== 'idle') {
        showAppAlert('لا يمكن بدء إعادة بناء كاملة أثناء وجود عملية تمثيلات جارية أو متوقفة مؤقتاً. أكملها أو ألغِها (إيقاف) أولاً.');
        return;
    }
    showAppConfirm(
        'إعادة بناء كل التمثيلات الدلالية للمكتبة\n\n' +
        'ستُحذف جميع التمثيلات الدلالية الحالية، ثم تُبنى من جديد بالنموذج المضبوط في config.ini. ' +
        'يتطلب ذلك وقتاً طويلاً، وقد يمتد لأيام بحسب الحد اليومي للمفاتيح. ' +
        'وإلى أن يكتمل البناء يشمل البحث الدلالي جزءاً فقط من المكتبة (البحث النصي لا يتأثر).\n\n' +
        'سيُجرى الآن اختبار بصفحة واحدة، ولن يُحذف شيء قبل نجاحه وقبل تأكيدك النهائي.',
        runReembedCheck,
        { confirmLabel: 'متابعة' }
    );
}

function runReembedCheck() {
    showJobToast('جارٍ اختبار النموذج الجديد...');
    fetch('/api/embed/rebuild/check', { method: 'POST' })
        .then(function(res) { return res.json(); })
        .then(function(data) {
            hideJobToast();
            if (data.status !== 'ok') {
                showAppAlert(data.message || 'فشل اختبار النموذج. لم يُحذف شيء.', { isError: true });
                return;
            }
            var msg = 'نجح الاختبار ✓\n\n' +
                'النموذج: ' + data.model + '\n' +
                'طول المتجه: ' + data.dim;
            if (data.size_changed) {
                msg += ' (يختلف عن الحالي: ' + data.current_dim + ' — سيُعاد إنشاء جدولَي البحث الدلالي)';
            }
            msg += '\n\n⚠️ تأكيد نهائي: ستُحذف الآن ' + data.embedded + ' تمثيلاً دلالياً، ' +
                'وتُبنى ' + data.slides + ' صفحة من جديد. لا يمكن التراجع عن هذه الخطوة. ' +
                'يُنصح بأخذ نسخة احتياطية من library.db قبل المتابعة.';
            showAppConfirm(msg, function() { startEmbedding('/api/embed/rebuild/start'); },
                           { confirmLabel: 'حذف وإعادة البناء' });
        })
        .catch(function(err) {
            hideJobToast();
            console.error('Re-embed check error:', err);
            showAppAlert('تعذر الاتصال بالخادم. تأكد من تشغيله.', { isError: true });
        });
}

function startEmbedding(url) {
    var btn = document.getElementById('btn-embed');
    var btnRefresh = document.getElementById('btn-refresh');

    fetch(url || '/api/embed/start', { method: 'POST' })
        .then(function(res) { return res.json(); })
        .then(function(data) {
            if (data.status === 'error') {
                showAppAlert(data.message, { isError: true });
                return;
            }
            btnRefresh.disabled = true;
            setLibraryOpsBusy(true);
            // setLibraryOpsBusy(true) disables btn-embed along with the
            // other library-write buttons — undo that specifically here so
            // the button stays clickable, since a second click on it is
            // now how the user pauses the run rather than something to
            // block while busy.
            btn.disabled = false;
            btn.dataset.state = 'running';
            btn.classList.add('active-toggle');
            btn.classList.remove('paused-toggle');
            // Label stays "⚡ تمثيلات" (no width change in the top bar); progress goes to the toast.
            setEmbedBtnTitle(btn, 'اضغط للإيقاف المؤقت');
            embedCancelRequested = false;
            document.getElementById('btn-embed-cancel').classList.remove('hidden');
            showJobToast('جارٍ البناء...');
            pollEmbedStatus();
        })
        .catch(function(err) {
            console.error('Embed start error:', err);
            showAppAlert('تعذر الاتصال بالخادم. تأكد من تشغيله.', { isError: true });
        });
}

function cancelEmbedding() {
    var cancelBtn = document.getElementById('btn-embed-cancel');
    embedCancelRequested = true;
    cancelBtn.disabled = true;
    showJobToast('جارٍ الإلغاء...');
    // Like pausing, the backend only acts at the next batch boundary; the
    // status poll picks up the terminal 'cancelled' state and resets the UI.
    fetch('/api/embed/cancel', { method: 'POST' })
        .then(function(res) { return res.json(); })
        .then(function(data) {
            if (data.status === 'error') {
                embedCancelRequested = false;
                showAppAlert(data.message, { isError: true });
            }
        })
        .catch(function(err) {
            console.error('Embed cancel error:', err);
            embedCancelRequested = false;
        })
        .finally(function() {
            cancelBtn.disabled = false;
        });
}

function pauseEmbedding() {
    var btn = document.getElementById('btn-embed');
    // Pausing isn't instant — the background thread only checks for it at
    // the next batch boundary — so reflect the request immediately instead
    // of leaving the button looking like a dead click for a few seconds.
    btn.disabled = true;
    showJobToast('جارٍ الإيقاف المؤقت...');
    fetch('/api/embed/pause', { method: 'POST' })
        .then(function(res) { return res.json(); })
        .then(function(data) {
            if (data.status === 'error') {
                showAppAlert(data.message, { isError: true });
                btn.disabled = false;
            }
            // On success, the next status poll will pick up 'paused' and
            // finish updating the button — see pollEmbedStatus.
        })
        .catch(function(err) {
            console.error('Embed pause error:', err);
            btn.disabled = false;
        });
}

function pollEmbedStatus() {
    var btn = document.getElementById('btn-embed');
    if (embedPollInterval) clearInterval(embedPollInterval);

    embedPollInterval = setInterval(function() {
        fetch('/api/embed/status')
            .then(function(res) { return res.json(); })
            .then(function(data) {
                if (data.status === 'running') {
                    btn.disabled = false;
                    btn.dataset.state = 'running';
                    btn.classList.add('active-toggle');
                    btn.classList.remove('paused-toggle');
                    setEmbedBtnTitle(btn, 'اضغط للإيقاف المؤقت');
                    document.getElementById('btn-embed-cancel').classList.remove('hidden');
                    showJobToast(embedCancelRequested ? 'جارٍ الإلغاء...' :
                        'جارٍ البناء... (' + data.processed + '/' + data.total_missing + ')');
                    return;
                }

                if (data.status === 'paused') {
                    clearInterval(embedPollInterval);
                    embedPollInterval = null;
                    document.getElementById('btn-refresh').disabled = false;
                    setLibraryOpsBusy(false);
                    btn.disabled = false;
                    btn.dataset.state = 'paused';
                    btn.classList.remove('active-toggle');
                    btn.classList.add('paused-toggle');
                    // Label unchanged; the x/y count + resume hint go in the tooltip.
                    setEmbedBtnTitle(btn, 'متوقف مؤقتاً (' + data.processed + '/' + data.total_missing +
                        ') — اضغط للاستئناف');
                    hideJobToast();
                    return;
                }

                // Terminal states only — 'done', 'partial', 'error'. Poll
                // keeps going for anything else (including an unexpected
                // stray 'idle', which used to be misread here as "job
                // already finished with 0 missing" during the brief window
                // right after /api/embed/start before the backend had
                // updated its status — now closed server-side too, but
                // this stays as a defensive second layer).
                if (data.status !== 'done' && data.status !== 'partial' && data.status !== 'error' && data.status !== 'cancelled') {
                    return;
                }
                clearInterval(embedPollInterval);
                embedPollInterval = null;
                finishEmbeddingUI(data);
            })
            .catch(function(err) {
                console.error('Embed status error:', err);
            });
    }, 1000);
}

function finishEmbeddingUI(data) {
    var btn = document.getElementById('btn-embed');

    document.getElementById('btn-refresh').disabled = false;
    setLibraryOpsBusy(false);
    btn.disabled = false;
    btn.dataset.state = 'idle';
    btn.classList.remove('active-toggle');
    btn.classList.remove('paused-toggle');
    btn.textContent = '⚡ تمثيلات';
    setEmbedBtnTitle(btn, null);
    hideJobToast();
    embedCancelRequested = false;

    if (data.status === 'cancelled') {
        // User-initiated: no result modal. Stored embeddings stay, so
        // refresh the tree's embedding indicators.
        loadBooks();
        invalidateCatTree();
        return;
    }
    if (data.status === 'error') {
        showAppAlert('حدث خطأ أثناء بناء التمثيلات الدلالية:\n' + data.message, { isError: true });
        return;
    }
    if (data.total_missing === 0) {
        showAppAlert(data.message || 'جميع الصفحات لديها تمثيلات دلالية بالفعل. لا شيء يحتاج معالجة.');
        return;
    }

    var msg = '';
    if (data.is_rebuild) {
        msg += '⚠️ تنبيه: معظم التمثيلات الدلالية كانت مفقودة — هذه إعادة بناء كاملة، وليست استئنافاً.\n\n';
    }

    if (data.status === 'partial') {
        msg += 'اكتمل جزئياً: تم بناء ' + data.embedded + ' من ' + data.total_missing + ' صفحة.';
        msg += '\nنفدت جميع مفاتيح API المتاحة (' + data.keys_exhausted + ' مفتاح). ';
        msg += 'يُرجَّح أنها بلغت الحدَّ اليومي — أعد التشغيل غداً لاستئناف البناء من حيث توقف.';
        msg += '\nالصفحات المتبقية (' + data.skipped + ') ستُعالَج في الجلسة القادمة.';
    } else {
        msg += 'اكتمل بنجاح: تم بناء ' + data.embedded + ' تمثيلاً دلالياً جديداً.';
        if (data.keys_exhausted > 0) {
            msg += '\n(تم التبديل بين ' + data.keys_exhausted + ' مفتاح(مفاتيح) API أثناء العملية.)';
        }
    }
    if (data.rejected > 0) {
        msg += '\nتعذّر على Google تمثيل ' + data.rejected + ' صفحة (رفضها)، وتم تخطيها ولن تُعاد محاولتها حتى إعادة تشغيل التطبيق.';
    }
    showAppAlert(msg);
    loadBooks(); // Refresh to update embedding indicators in tree
    invalidateCatTree();
}

// If the page is reloaded/reopened while an embedding job is still
// running (or paused) server-side, pick that state back up — mirrors
// resumeImportTocAllIfRunning below. A 'paused' job also needs to be
// picked up here (unlike the TOC-import equivalent) since pausing frees
// the library write lock, so syncLibraryWriteLockUI()'s generic busy-check
// alone wouldn't reflect it.
function resumeEmbedIfRunning() {
    fetch('/api/embed/status')
        .then(function(res) { return res.json(); })
        .then(function(data) {
            var btn = document.getElementById('btn-embed');
            if (data.status === 'running') {
                document.getElementById('btn-refresh').disabled = true;
                setLibraryOpsBusy(true);
                btn.disabled = false;
                btn.dataset.state = 'running';
                btn.classList.add('active-toggle');
                setEmbedBtnTitle(btn, 'اضغط للإيقاف المؤقت');
                document.getElementById('btn-embed-cancel').classList.remove('hidden');
                showJobToast('جارٍ البناء...');
                pollEmbedStatus();
            } else if (data.status === 'paused') {
                btn.dataset.state = 'paused';
                btn.classList.add('paused-toggle');
                setEmbedBtnTitle(btn, 'متوقف مؤقتاً (' + data.processed + '/' + data.total_missing +
                    ') — اضغط للاستئناف');
            }
        })
        .catch(function(err) {
            console.error('Embed resume-check error:', err);
        });
}


var tocAllPollInterval = null;

function startImportTocAll() {
    var btn = document.getElementById('btn-import-toc-all');
    var stopBtn = document.getElementById('btn-import-toc-all-stop');
    var forceCheckbox = document.getElementById('chk-import-toc-all-force');
    var force = !!(forceCheckbox && forceCheckbox.checked);

    fetch('/api/import_toc_all/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: force })
    })
        .then(function(res) { return res.json(); })
        .then(function(data) {
            if (data.status === 'error') {
                showAppAlert(data.message, { isError: true });
                return;
            }
            document.getElementById('btn-refresh').disabled = true;
            document.getElementById('btn-embed').disabled = true;
            setLibraryOpsBusy(true);
            btn.disabled = true;
            btn.classList.add('active-toggle');
            stopBtn.classList.remove('hidden');
            showJobToast('جارٍ الاستيراد...');
            pollImportTocAllStatus();
        })
        .catch(function(err) {
            console.error('Import TOC all start error:', err);
            showAppAlert('تعذر الاتصال بالخادم. تأكد من تشغيله.', { isError: true });
        });
}

function pollImportTocAllStatus() {
    var btn = document.getElementById('btn-import-toc-all');
    var stopBtn = document.getElementById('btn-import-toc-all-stop');

    if (tocAllPollInterval) clearInterval(tocAllPollInterval);

    tocAllPollInterval = setInterval(function() {
        fetch('/api/import_toc_all/status')
            .then(function(res) { return res.json(); })
            .then(function(data) {
                if (data.running) {
                    var label = 'جارٍ الاستيراد... (' + data.processed + '/' + data.total_books + ')';
                    if (data.current_book_title) label += ' — ' + data.current_book_title;
                    // Button label stays fixed; the progress text goes to the toast.
                    showJobToast(label);
                    return;
                }

                clearInterval(tocAllPollInterval);
                tocAllPollInterval = null;

                document.getElementById('btn-refresh').disabled = false;
                document.getElementById('btn-embed').disabled = false;
                setLibraryOpsBusy(false);
                btn.disabled = false;
                btn.classList.remove('active-toggle');
                btn.textContent = '📑 استيراد الفهارس';
                stopBtn.classList.add('hidden');
                hideJobToast();

                showTocImportReport(data);
                loadBooks(); // Refresh tree so any new headings/TOC indicators show up
                invalidateCatTree();
            })
            .catch(function(err) {
                console.error('Import TOC all status error:', err);
            });
    }, 1000);
}

function stopImportTocAll() {
    var stopBtn = document.getElementById('btn-import-toc-all-stop');
    stopBtn.disabled = true;
    stopBtn.textContent = 'جارٍ الإيقاف...';
    fetch('/api/import_toc_all/stop', { method: 'POST' })
        .then(function(res) { return res.json(); })
        .catch(function(err) { console.error('Stop error:', err); })
        .finally(function() {
            stopBtn.disabled = false;
            stopBtn.textContent = 'إيقاف';
        });
}

// ── Job-progress toast ──
// One shared, non-blocking toast (#job-toast in index.html) for the long
// library jobs (⚡ تمثيلات, 📑 استيراد الفهارس). Their progress text used to be written into the
// top-bar button labels, which grew with the text and pushed neighbouring
// buttons off-screen; the buttons now keep their fixed labels and the
// changing text lives here. Shown while a job runs, hidden when it ends or
// pauses (final results still go through showAppAlert / the TOC report).
function showJobToast(text) {
    var toast = document.getElementById('job-toast');
    if (!toast) return;
    document.getElementById('job-toast-text').textContent = text;
    toast.classList.remove('hidden');
    positionJobToast();
    watchJobToastPosition();
}

function hideJobToast() {
    var toast = document.getElementById('job-toast');
    if (toast) toast.classList.add('hidden');
    // The cancel button belongs to the embeddings job only; never leave it
    // visible once the toast itself is gone (the TOC import's own stop
    // button is hidden by its own code).
    var cancelBtn = document.getElementById('btn-embed-cancel');
    if (cancelBtn) cancelBtn.classList.add('hidden');
}

// Centers the toast over #reader, just below the top bar (and tab strip, if
// shown), and caps its width to the reader's. Re-run on every toast update
// plus on resize, since the reader's box changes with the sidebar, the PDF
// split and the tab strip.
function positionJobToast() {
    var toast = document.getElementById('job-toast');
    var reader = document.getElementById('reader');
    if (!toast || !reader) return;
    var r = reader.getBoundingClientRect();
    toast.style.left = (r.left + r.width / 2) + 'px';
    toast.style.top = (r.top + 12) + 'px';
    toast.style.maxWidth = Math.max(160, r.width - 24) + 'px';
}

var jobToastWatching = false;
function watchJobToastPosition() {
    if (jobToastWatching) return;
    var reader = document.getElementById('reader');
    if (!reader) return;
    jobToastWatching = true;
    window.addEventListener('resize', positionJobToast);
    if (typeof ResizeObserver !== 'undefined') {
        new ResizeObserver(positionJobToast).observe(reader);
    }
}

// Sets #btn-embed's tooltip (pass null to restore the original one from the
// HTML). Per-state hints and the x/y counts live here, not in the label.
function setEmbedBtnTitle(btn, text) {
    if (btn.dataset.idleTitle === undefined) btn.dataset.idleTitle = btn.title;
    btn.title = text || btn.dataset.idleTitle;
}

// ── Generic app-styled alert modal ──
// Replaces every native alert() call across this file (connection errors,
// refresh/import/embed results, etc.) with an in-page modal that matches
// the app's palette and fonts — a native alert() is browser chrome and
// can't be styled at all. One shared overlay instance is reused for every
// call site; pass isError:true to tint the message the same "failure" red
// used elsewhere (e.g. #toc-report-failed-title), otherwise it reads as a
// normal/success message.
function showAppAlert(message, opts) {
    opts = opts || {};
    var overlay = document.getElementById('app-alert-overlay');
    var modal = overlay.querySelector('.app-alert-modal');
    document.getElementById('app-alert-message').textContent = message;
    modal.classList.toggle('app-alert-error', !!opts.isError);
    overlay.classList.remove('hidden');
}

function setupAppAlertModal() {
    var overlay = document.getElementById('app-alert-overlay');
    function close() { overlay.classList.add('hidden'); }
    document.getElementById('app-alert-close').addEventListener('click', close);
    document.getElementById('app-alert-ok').addEventListener('click', close);
    overlay.addEventListener('click', function(e) {
        if (e.target === this) close();
    });
}


// ── Generic app-styled confirm modal ──
// Replaces native confirm() the same way showAppAlert() replaces alert().
// Unlike confirm(), this can't return a value synchronously — it shows the
// modal and calls onConfirm() only if the user picks the confirm button.
// Callers that used to do `if (!confirm(msg)) return; ...rest...` now put
// `...rest...` inside the callback instead. Cancel, the close (x), and
// clicking the overlay backdrop all just dismiss with no callback.
function showAppConfirm(message, onConfirm, opts) {
    opts = opts || {};
    var overlay = document.getElementById('app-confirm-overlay');
    var okBtn = document.getElementById('app-confirm-ok');
    document.getElementById('app-confirm-message').textContent = message;
    okBtn.textContent = opts.confirmLabel || 'حذف';
    // Reassigned (not addEventListener'd) each call so the previous call's
    // callback never lingers and fires a second time on some later use of
    // this same shared modal instance.
    okBtn.onclick = function() {
        overlay.classList.add('hidden');
        onConfirm();
    };
    overlay.classList.remove('hidden');
}

function setupAppConfirmModal() {
    var overlay = document.getElementById('app-confirm-overlay');
    function close() { overlay.classList.add('hidden'); }
    document.getElementById('app-confirm-close').addEventListener('click', close);
    document.getElementById('app-confirm-cancel').addEventListener('click', close);
    overlay.addEventListener('click', function(e) {
        if (e.target === this) close();
    });
}


// ── Bulk TOC import completion report ──
// Replaces the old plain alert() so each failed book can carry a "لا تُظهر
// مجددًا" dismiss action (issue: failed books were re-listed in every
// subsequent report forever, even when the user already knew about and
// didn't care about that particular failure). A dismissed book is still
// retried on every run server-side — dismissal only silences it from this
// report, in case whatever was wrong with it gets fixed later.
function showTocImportReport(data) {
    var overlay = document.getElementById('toc-report-overlay');
    var summaryEl = document.getElementById('toc-report-summary');
    var failedSection = document.getElementById('toc-report-failed-section');
    var titleEl = document.getElementById('toc-report-failed-title');
    var dismissAllBtn = document.getElementById('toc-report-dismiss-all');
    var hiddenNote = document.getElementById('toc-report-hidden-note');

    var summary = data.stopped_early ? 'تم إيقاف العملية يدوياً.\n\n' : '';
    summary += 'تم الاستيراد: ' + data.imported.length +
        '   تم التخطي (يملك فهرساً بالفعل): ' + data.skipped.length +
        '   فشل: ' + data.failed.length;
    summaryEl.textContent = summary;

    var visible = data.failed.filter(function(f) { return !f.dismissed; });
    var hiddenCount = data.failed.length - visible.length;

    if (data.failed.length === 0) {
        failedSection.classList.add('hidden');
    } else {
        failedSection.classList.remove('hidden');
        titleEl.textContent = 'الكتب التي فشلت' + (visible.length !== data.failed.length ?
            ' (' + visible.length + ' من ' + data.failed.length + ')' : '');

        renderTocFailedList(visible);

        dismissAllBtn.classList.toggle('hidden', visible.length === 0);
        dismissAllBtn.onclick = function() {
            var ids = visible.map(function(f) { return f.id; });
            fetch('/api/import_toc_all/dismiss_failed', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ book_ids: ids })
            })
                .then(function(res) { return res.json(); })
                .then(function() {
                    visible.forEach(function(f) { f.dismissed = true; });
                    hiddenCount = data.failed.length - data.failed.filter(function(f) { return !f.dismissed; }).length;
                    renderTocFailedList([]);
                    dismissAllBtn.classList.add('hidden');
                    titleEl.textContent = 'الكتب التي فشلت (0 من ' + data.failed.length + ')';
                    renderHiddenNote();
                })
                .catch(function(err) { console.error('Dismiss-all error:', err); });
        };

        renderHiddenNote();
    }

    function renderHiddenNote() {
        if (hiddenCount > 0) {
            hiddenNote.innerHTML = '';
            hiddenNote.appendChild(document.createTextNode(
                hiddenCount + ' كتاب مخفي بناءً على طلبك السابق. '
            ));
            var resetBtn = document.createElement('button');
            resetBtn.type = 'button';
            resetBtn.textContent = 'إعادة إظهار الكل';
            resetBtn.onclick = function() {
                fetch('/api/import_toc_all/dismissed_reset', { method: 'POST' })
                    .then(function(res) { return res.json(); })
                    .then(function() {
                        data.failed.forEach(function(f) { f.dismissed = false; });
                        showTocImportReport(data); // re-render from scratch with everything visible again
                    })
                    .catch(function(err) { console.error('Dismiss-reset error:', err); });
            };
            hiddenNote.appendChild(resetBtn);
        } else {
            hiddenNote.textContent = '';
        }
    }

    overlay.classList.remove('hidden');
}

function renderTocFailedList(items) {
    var listEl = document.getElementById('toc-report-failed-list');
    listEl.innerHTML = '';
    items.forEach(function(f) {
        var li = document.createElement('li');
        li.className = 'toc-report-failed-item';

        var textDiv = document.createElement('div');
        textDiv.className = 'toc-report-failed-item-text';
        var titleDiv = document.createElement('div');
        titleDiv.className = 'toc-report-failed-item-title';
        titleDiv.textContent = f.title;
        var msgDiv = document.createElement('div');
        msgDiv.className = 'toc-report-failed-item-message';
        msgDiv.textContent = f.message;
        textDiv.appendChild(titleDiv);
        textDiv.appendChild(msgDiv);

        var dismissBtn = document.createElement('button');
        dismissBtn.type = 'button';
        dismissBtn.className = 'toc-report-dismiss-one';
        dismissBtn.textContent = 'لا تُظهر مجددًا';
        dismissBtn.onclick = function() {
            fetch('/api/import_toc_all/dismiss_failed', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ book_id: f.id })
            })
                .then(function(res) { return res.json(); })
                .then(function() {
                    f.dismissed = true;
                    li.remove();
                })
                .catch(function(err) { console.error('Dismiss error:', err); });
        };

        li.appendChild(textDiv);
        li.appendChild(dismissBtn);
        listEl.appendChild(li);
    });
}

function setupTocReportModal() {
    document.getElementById('toc-report-close').addEventListener('click', function() {
        document.getElementById('toc-report-overlay').classList.add('hidden');
    });
    document.getElementById('toc-report-overlay').addEventListener('click', function(e) {
        if (e.target === this) this.classList.add('hidden');
    });
}


// If the page is reloaded/reopened while a universal TOC import job is
// still running server-side (e.g. the browser tab was closed but the
// server kept going), pick the running state back up instead of the
// button silently looking idle while a job is actually in progress.
function resumeImportTocAllIfRunning() {
    fetch('/api/import_toc_all/status')
        .then(function(res) { return res.json(); })
        .then(function(data) {
            if (!data.running) return;
            document.getElementById('btn-refresh').disabled = true;
            document.getElementById('btn-embed').disabled = true;
            setLibraryOpsBusy(true);
            var btn = document.getElementById('btn-import-toc-all');
            btn.disabled = true;
            btn.classList.add('active-toggle');
            document.getElementById('btn-import-toc-all-stop').classList.remove('hidden');
            showJobToast('جارٍ الاستيراد...');
            pollImportTocAllStatus();
        })
        .catch(function(err) {
            console.error('Import TOC all resume-check error:', err);
        });
}



// ── Tree Rendering ──
// Clusters consecutive books sharing the same folder into "volume
// groups" (one collapsible parent per multi-part book). Each folder is
// dedicated to exactly one book — never shared between unrelated books —
// so any folder holding more than one book file is treated as a group,
// regardless of whether any member has a numeric part_label (e.g. a
// folder with only "الكتاب.html" + "المقدمة.html" groups too). A
// single-file folder stays standalone. /api/books already returns books
// pre-ordered by folder/sort_num/title, so one linear pass is enough —
// no separate sort needed here.
function groupBooksByVolume(bookList) {
    var groups = [];
    var i = 0;
    while (i < bookList.length) {
        var b = bookList[i];
        var run = [b];
        var j = i + 1;
        if (b.folder) {
            while (j < bookList.length && bookList[j].folder === b.folder) {
                run.push(bookList[j]);
                j++;
            }
        }
        // Any folder holding more than one book file is a multi-part set —
        // grouping no longer depends on a numeric part_label existing.
        // part_label (when present) still drives ordering/labeling within
        // the group; it just doesn't gate whether a group forms at all.
        // This covers folders like "الكتاب" + "المقدمة" with no numeric
        // filenames, which previously fell through as two standalone books.
        var isVolumeSet = run.length > 1;
        if (isVolumeSet) {
            groups.push({ isGroup: true, books: run });
        } else {
            run.forEach(function(single) { groups.push({ isGroup: false, books: [single] }); });
        }
        i = j;
    }
    return groups;
}

// ── #book-tree sort modes ──
// Sorting happens on the GROUPS produced by groupBooksByVolume(), never
// on the flat `books` array: that function detects a multi-part book by
// finding a *consecutive run* of same-folder rows, so reordering books
// first would shatter every volume set into standalone entries. Grouping
// first, then reordering whole groups, keeps each set intact and moves it
// as one unit — and leaves ordering *within* a set alone (still
// part_label/sort_num order from /api/books, which is the only correct
// order for volumes).
var UI_STATE_SORT_KEY = 'book_sort_mode';
var UI_STATE_READ_LOG_KEY = 'book_read_log';
var BOOK_SORT_MODES = ['default', 'abjadi', 'recent'];
var READ_LOG_MAX = 300;   // cap so the persisted map can't grow forever

var currentSortMode = 'default';
var bookSortBar = null;      // resolved in setupBookSort()
var bookLetterBar = null;

// The label a group actually shows in the tree, so sorting matches what
// the eye reads: createVolumeGroupNode titles a set by its folder (with
// the first book's title as fallback), while a standalone book shows its
// own title.
function groupSortLabel(group) {
    if (group.isGroup) {
        return group.books[0].folder || group.books[0].title || '';
    }
    return group.books[0].title || '';
}

// Most recent read across a group's parts: opening volume 3 should pull
// the whole set to the top, not just that one part.
function groupLastRead(group, log) {
    var newest = 0;
    group.books.forEach(function(b) {
        var t = log[String(b.id)];
        if (typeof t === 'number' && t > newest) newest = t;
    });
    return newest;
}

function sortBookGroups(groups, mode) {
    if (mode === 'abjadi') {
        groups.sort(function(a, b) {
            return arCompare(groupSortLabel(a), groupSortLabel(b));
        });
    } else if (mode === 'recent') {
        var log = uiStateGet(UI_STATE_READ_LOG_KEY, {}) || {};
        groups.sort(function(a, b) {
            var ta = groupLastRead(a, log);
            var tb = groupLastRead(b, log);
            if (ta !== tb) return tb - ta;   // newest first
            // Never-read books all share timestamp 0; fall back to
            // alphabetical so that tail is ordered rather than arbitrary.
            return arCompare(groupSortLabel(a), groupSortLabel(b));
        });
    }
    // 'default' deliberately does nothing: /api/books already returns
    // folder/sort_num/title order, and that IS the default view.
    return groups;
}

// Stamps "read now" for a book. Called from loadBookContent, the single
// funnel every open goes through (main tree, categories curtain, search
// result, session restore), so no caller needs to remember to log.
// Deliberately separate from last_reading_session: that holds ONE book
// plus its scroll anchor for resume-where-you-left-off, whereas this is a
// per-book history map, which is what a "recently read" ordering needs.
function recordBookRead(bookId) {
    if (!bookId) return;
    var stored = uiStateGet(UI_STATE_READ_LOG_KEY, {}) || {};
    var log = {};
    Object.keys(stored).forEach(function(k) {
        if (typeof stored[k] === 'number') log[k] = stored[k];
    });
    log[String(bookId)] = Date.now();

    var keys = Object.keys(log);
    if (keys.length > READ_LOG_MAX) {
        keys.sort(function(a, b) { return log[b] - log[a]; });
        var trimmed = {};
        keys.slice(0, READ_LOG_MAX).forEach(function(k) { trimmed[k] = log[k]; });
        log = trimmed;
    }
    uiStateSet(UI_STATE_READ_LOG_KEY, log);
}

// ── Letter jump bar ──
// Only meaningful under أبجدي order, so it's hidden in the other two
// modes. Letters are read off the already-rendered nodes' data-sort-key
// (set in renderBookTree) rather than recomputed from `books`, so the bar
// can never disagree with the order actually on screen.
var AR_JUMP_LETTERS = [
    'ا', 'ب', 'ت', 'ث', 'ج', 'ح', 'خ', 'د', 'ذ', 'ر', 'ز', 'س', 'ش',
    'ص', 'ض', 'ط', 'ظ', 'ع', 'غ', 'ف', 'ق', 'ك', 'ل', 'م', 'ن', 'ه',
    'و', 'ي'
];

function renderLetterBar() {
    if (!bookLetterBar) return;

    var show = currentSortMode === 'abjadi';
    bookLetterBar.classList.toggle('hidden', !show);
    if (!show) {
        bookLetterBar.innerHTML = '';
        return;
    }

    // Which initials actually have a book, so empty letters can be dimmed
    // instead of silently doing nothing on click.
    var present = {};
    bookTree.querySelectorAll(':scope > [data-sort-key]').forEach(function(el) {
        var key = el.dataset.sortKey || '';
        if (key) present[key.charAt(0)] = true;
    });

    bookLetterBar.innerHTML = '';
    AR_JUMP_LETTERS.forEach(function(letter) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'letter-jump-btn';
        btn.textContent = letter;
        if (present[letter]) {
            btn.title = 'الانتقال إلى حرف ' + letter;
            btn.addEventListener('click', function() { jumpToLetter(letter); });
        } else {
            btn.classList.add('empty');
            btn.disabled = true;
            btn.title = 'لا كتب تبدأ بحرف ' + letter;
        }
        bookLetterBar.appendChild(btn);
    });
}

function jumpToLetter(letter) {
    var nodes = bookTree.querySelectorAll(':scope > [data-sort-key]');
    for (var i = 0; i < nodes.length; i++) {
        var key = nodes[i].dataset.sortKey || '';
        if (key.charAt(0) === letter) {
            nodes[i].scrollIntoView({ block: 'start', behavior: 'smooth' });
            // Brief visual confirmation of where the jump landed, since a
            // smooth scroll alone can leave it ambiguous which row was
            // targeted when several share an initial.
            nodes[i].classList.add('letter-jump-target');
            setTimeout(function(node) {
                return function() { node.classList.remove('letter-jump-target'); };
            }(nodes[i]), 1200);
            return;
        }
    }
}

function setupBookSort() {
    bookSortBar = document.getElementById('book-sort-bar');
    bookLetterBar = document.getElementById('book-letter-bar');
    if (!bookSortBar) return;

    var saved = uiStateGet(UI_STATE_SORT_KEY, 'default');
    currentSortMode = BOOK_SORT_MODES.indexOf(saved) !== -1 ? saved : 'default';

    var buttons = bookSortBar.querySelectorAll('.book-sort-btn');
    buttons.forEach(function(btn) {
        btn.classList.toggle('active', btn.dataset.sort === currentSortMode);
        btn.addEventListener('click', function() {
            if (btn.dataset.sort === currentSortMode) return;
            currentSortMode = btn.dataset.sort;
            uiStateSet(UI_STATE_SORT_KEY, currentSortMode);
            buttons.forEach(function(b) {
                b.classList.toggle('active', b === btn);
            });
            renderBookTree();
        });
    });
}

// If `node` (a .tree-node) sits inside a collapsed volume-group, expands
// that one specific group so the node is actually visible. Shared by
// every place that highlights/reveals a book in the sidebar tree, so a
// book being pointed to is never left hidden inside a collapsed group.
function revealBookGroupIfCollapsed(node) {
    var groupAncestor = node && node.closest('.volume-group');
    if (groupAncestor && groupAncestor._setExpanded) {
        groupAncestor._setExpanded(true);
    }
    // #cat-tree's own collapsible wrapper — no _setExpanded helper exists
    // for it (see buildCatGroupNode), so replicate its header-click toggle
    // logic directly: drop `hidden` on the children wrap and flip the
    // arrow glyph to match, exactly like the header's own click handler.
    var catGroupAncestor = node && node.closest('.cat-group');
    if (catGroupAncestor) {
        var childrenWrap = catGroupAncestor.querySelector('.cat-group-children');
        var arrow = catGroupAncestor.querySelector('.cat-group-arrow');
        if (childrenWrap) childrenWrap.classList.remove('hidden');
        if (arrow) arrow.textContent = '−';
    }
}

function createVolumeGroupNode(groupBooks) {
    var group = document.createElement('div');
    group.className = 'volume-group';

    var header = document.createElement('div');
    header.className = 'volume-group-header';

    var arrow = document.createElement('span');
    arrow.className = 'volume-group-arrow';
    arrow.textContent = '+';
    arrow.title = 'إظهار/إخفاء الأجزاء';

    var title = document.createElement('span');
    title.className = 'volume-group-title';
    title.textContent = groupBooks[0].folder || groupBooks[0].title;
    title.title = groupBooks[0].author || 'فتح الكتاب';

    header.appendChild(arrow);
    header.appendChild(title);
    group.appendChild(header);

    var childrenWrap = document.createElement('div');
    childrenWrap.className = 'volume-group-children'; // collapsed by default (no 'open' class)
    groupBooks.forEach(function(b) {
        childrenWrap.appendChild(createTreeNode(b, true));
    });
    group.appendChild(childrenWrap);

    var expanded = false;
    function setExpanded(val) {
        expanded = val;
        childrenWrap.classList.toggle('open', expanded);
        arrow.textContent = expanded ? '-' : '+';
        arrow.classList.toggle('expanded', expanded);
    }
    // Exposed so loadRestoredTabContent/switchActiveTabDOM/enterFocusMode/
    // openBookById/TOC-filter can force this specific group open when
    // they need to reveal a book inside it, without affecting any other
    // group's collapsed state.
    group._setExpanded = setExpanded;

    arrow.addEventListener('click', function(e) {
        e.stopPropagation();
        setExpanded(!expanded);
    });

    // Clicking the group's title only navigates to the beginning of the
    // book (its first volume in the existing sort order) — it does NOT
    // expand the group or that volume's TOC. Expanding the group is the
    // `+` arrow's job; expanding a volume's TOC is that volume's own
    // click job (see createTreeNode).
    //
    // This is a genuine 4th book-opening entry point (distinct from a
    // plain book-tree node click, a TOC heading click, and a search
    // result) that was missed when openBook()/attachOpenTrigger were
    // first wired -- found later via an audit, not part of the original
    // three-entry-point design discussion. Given the "same treatment for
    // all" instruction that governed the other three, it gets the same
    // gate + new-tab trigger here for consistency, even though it wasn't
    // explicitly named at the time.
    attachOpenTrigger(title, function(e) {
        var firstBook = groupBooks[0];
        var wantsNewTab = isNewTabClick(e);
        // skipTreeHighlight: true for the in-place case, same reasoning
        // as createTreeNode's own handler above: this function is shared
        // between #book-tree (via createVolumeGroupNode's direct caller)
        // and #cat-tree (via buildCatBookNode -- see that function's own
        // comment confirming the sharing), but openBook's in-place
        // fallback (openBookById) only ever queries #book-tree. Using
        // childrenWrap here (scoped to whichever tree this group was
        // actually built in, since createVolumeGroupNode itself is
        // called once per pane) instead of a bookTree-qualified query is
        // what makes the highlight correct for a #cat-tree click too.
        if (!wantsNewTab) {
            var firstNode = childrenWrap.querySelector('.tree-node[data-book-id="' + firstBook.id + '"]');
            if (firstNode) {
                document.querySelectorAll('.tree-node.active').forEach(function(n) { n.classList.remove('active'); });
                firstNode.classList.add('active');
            }
        }
        // Pane detection via .closest('#cat-tree'), same established
        // pattern as activeHeadingTrackerFor/focusControllerFor above --
        // needed so a new-tab open from a #cat-tree group highlights
        // #cat-tree, not #book-tree (openBook's newTab branch otherwise
        // defaults sourceRoot to bookTree, matching openBookById's own
        // long-standing #book-tree-only behavior for non-tree callers).
        var sourceRoot = title.closest('#cat-tree') ? catTree : bookTree;
        openBook(firstBook.id, null, { newTab: wantsNewTab, skipTreeHighlight: true, sourceRoot: sourceRoot });
    });

    return group;
}

// ── Tree state capture/restore (survives a renderBookTree()/renderCatTree()
//    rebuild) ──
// Both renderers do a full innerHTML wipe-and-rebuild on every refresh
// (library update, embedding completion, bulk TOC import, DB link, or the
// categories curtain reloading after invalidation — see invalidateCatTree
// below). Without this, every one of those silently threw away which
// books/groups were expanded, which heading was highlighted, and the
// tree's own scroll position — even when nothing the user was actually
// reading had changed. One shared pair of functions since #book-tree and
// #cat-tree are built from the exact same createTreeNode/
// createVolumeGroupNode markup (see buildCatBookNode's comment).
function captureTreeState(root) {
    var expandedBookIds = [];
    root.querySelectorAll('.tree-node[data-book-id]').forEach(function(node) {
        var children = node.querySelector(':scope > .tree-children');
        if (children && children.classList.contains('open')) {
            expandedBookIds.push(node.dataset.bookId);
        }
    });

    // Groups (multi-volume books) have no stable id — keyed by their
    // visible title text instead, same as how a human would recognize
    // "the same group" across a rebuild.
    var expandedGroupLabels = [];
    root.querySelectorAll('.volume-group').forEach(function(g) {
        var wrap = g.querySelector('.volume-group-children');
        var titleEl = g.querySelector('.volume-group-title');
        if (wrap && titleEl && wrap.classList.contains('open')) {
            expandedGroupLabels.push(titleEl.textContent);
        }
    });
    root.querySelectorAll('.cat-group').forEach(function(g) {
        var wrap = g.querySelector('.cat-group-children');
        var labelEl = g.querySelector('.cat-group-label');
        if (wrap && labelEl && !wrap.classList.contains('hidden')) {
            expandedGroupLabels.push(labelEl.textContent);
        }
    });

    var activeNode = root.querySelector('.tree-node.active');
    var activeBookId = activeNode ? activeNode.dataset.bookId : null;

    // The highlighted heading is captured directly as its tracker id —
    // NOT derived by looking it up in currentBookStructure, which only
    // holds headings for whichever book is currently open in the main
    // reader. That lookup silently failed (activeHeadingSlide stayed
    // null) any time the curtain being captured was showing a different
    // book than the one actively being read — a completely normal case,
    // not a race — and a null activeHeadingSlide is exactly what left
    // restoreTreeState with nothing to reveal down to, stalling at the
    // book/part title. The id has no such dependency: it's read straight
    // off this pane's own tracker.
    //
    // Slide number is kept too, as a fallback only: if a library-update
    // run reprocessed this book before restore happens, the old heading
    // ids would've been deleted/reinserted under new ones and won't
    // resolve. revealTOCHeadingForSlide tries the exact id first and
    // only falls back to slide-number nearest-match (which can land on
    // an adjacent heading, not this exact one) if the id lookup misses.
    var tracker = (root === catTree) ? catActiveHeading : mainActiveHeading;
    var activeHeadingId = (activeBookId && tracker.currentId) ? tracker.currentId : null;
    var activeHeadingSlide = null;
    if (activeHeadingId && currentBookStructure && String(currentBookId) === String(activeBookId)) {
        var h = currentBookStructure.find(function(x) { return String(x.id) === String(activeHeadingId); });
        if (h) activeHeadingSlide = h.slide_number;
    }

    return {
        expandedBookIds: expandedBookIds,
        expandedGroupLabels: expandedGroupLabels,
        activeBookId: activeBookId,
        activeHeadingId: activeHeadingId,
        activeHeadingSlide: activeHeadingSlide,
        scrollTop: root.scrollTop
    };
}

// Scrolls `el` into view INSIDE `root` only (mode 'center' or 'nearest').
// Element.scrollIntoView walks every scrollable ancestor, which is wrong
// for a tree that may be restored while its curtain is folded away
// off-screen; this touches nothing but the tree's own scrollTop.
function scrollElInPane(root, el, mode) {
    if (!root || !el) return;
    var r = root.getBoundingClientRect();
    var e = el.getBoundingClientRect();
    if (mode === 'nearest') {
        if (e.top < r.top) root.scrollTop += e.top - r.top;
        else if (e.bottom > r.bottom) root.scrollTop += e.bottom - r.bottom;
        return;
    }
    root.scrollTop += (e.top - r.top) - (root.clientHeight / 2 - e.height / 2);
}

// Per-root generation counter. resetTreeToFresh bumps it, which marks
// every restoreTreeState still in flight for that root as stale so its
// late async continuations (expanding a TOC, highlighting a heading) can't
// paint an old state onto a tree that has since been reset for another tab.
function treeGen(root) { return root._treeGen || 0; }

// Puts a tree back to its "fresh app" look: nothing expanded, nothing
// highlighted, scrolled to the top. #book-tree/#cat-tree are single shared
// DOM trees, so a tab switch must first wipe the previous tab's state --
// restoreTreeState is purely additive and would otherwise leave that
// tab's expanded books and groups behind. Loaded TOC content stays in the
// DOM (only open/closed changes), so this is cheap.
function resetTreeToFresh(root) {
    root._treeGen = treeGen(root) + 1;
    root.querySelectorAll('.tree-node.active').forEach(function(n) { n.classList.remove('active'); });
    root.querySelectorAll('.tree-heading.active-heading').forEach(function(h) { h.classList.remove('active-heading'); });
    root.querySelectorAll('.tree-children.open').forEach(function(c) { c.classList.remove('open'); });
    root.querySelectorAll('.tree-arrow.expanded').forEach(function(a) { a.classList.remove('expanded'); });
    root.querySelectorAll('.tree-node[data-toc-reveal-pending]').forEach(function(n) { delete n.dataset.tocRevealPending; });
    root.querySelectorAll('.volume-group').forEach(function(g) { if (g._setExpanded) g._setExpanded(false); });
    root.querySelectorAll('.cat-group').forEach(function(g) {
        var wrap = g.querySelector('.cat-group-children');
        var arrow = g.querySelector('.cat-group-arrow');
        if (wrap) wrap.classList.add('hidden');
        if (arrow) arrow.textContent = '+';
    });
    root.scrollTop = 0;
}

// Returns a Promise that settles once every async piece (TOC fetches,
// heading reveal) has landed. Existing callers (tree rebuilds) ignore it.
// opts.exactScroll: re-apply state.scrollTop after the async pieces land,
//   overriding the heading reveal's own scroll -- what a tab restore wants
//   (the saved scroll position IS the state); a rebuild keeps the old
//   "reveal wins" behaviour.
// opts.isStale: () => bool, lets the caller abandon a restore that has
//   been superseded (another tab switch).
function restoreTreeState(root, state, opts) {
    if (!state) return Promise.resolve();
    opts = opts || {};
    var gen = treeGen(root);
    var stale = function() { return treeGen(root) !== gen || (opts.isStale ? opts.isStale() : false); };
    var pending = [];

    // 1. Groups first, so the book nodes inside become reachable for the
    //    steps below.
    var groupLabels = state.expandedGroupLabels;
    if (state.trimGroups) {
        // New-session restore: open only the group(s) containing the
        // active book, found from the live DOM.
        groupLabels = [];
        var an = state.activeBookId && root.querySelector('.tree-node[data-book-id="' + state.activeBookId + '"]');
        var g = an && an.parentElement && an.parentElement.closest('.volume-group, .cat-group');
        while (g) {
            var lbl = g.querySelector(':scope > .volume-group-header .volume-group-title, :scope > .cat-group-header .cat-group-label, .volume-group-title, .cat-group-label');
            if (lbl) groupLabels.push(lbl.textContent);
            g = g.parentElement && g.parentElement.closest('.volume-group, .cat-group');
        }
    }
    groupLabels.forEach(function(label) {
        var titleEl = Array.from(root.querySelectorAll('.volume-group-title, .cat-group-label'))
            .find(function(el) { return AD.norm(el.textContent) === AD.norm(label); });
        if (titleEl) revealBookGroupIfCollapsed(titleEl);
    });

    // 2. Every previously-expanded book's TOC, except the active one --
    //    that one gets step 3's richer treatment. Goes through
    //    loadBookStructure directly rather than simulating a click, since
    //    the click handler also marks the book active and reloads it.
    state.expandedBookIds.forEach(function(id) {
        if (id === state.activeBookId) return;
        var node = root.querySelector('.tree-node[data-book-id="' + id + '"]');
        if (!node) return;
        var children = node.querySelector(':scope > .tree-children');
        var arrow = node.querySelector('.tree-arrow');
        if (!children) return;
        pending.push(loadBookStructure(id, children).then(function() {
            if (stale()) return;
            children.classList.add('open');
            if (arrow) arrow.classList.add('expanded');
        }));
    });

    // 3. The active book: re-apply the .active marker, then reveal its TOC
    //    and highlight the heading that was highlighted before.
    if (state.activeBookId) {
        var activeNode = root.querySelector('.tree-node[data-book-id="' + state.activeBookId + '"]');
        if (activeNode) {
            activeNode.classList.add('active');
            if (state.activeHeadingId != null || state.activeHeadingSlide != null) {
                pending.push(revealTOCHeadingForSlide(state.activeBookId, state.activeHeadingSlide, root, state.activeHeadingId, stale));
            } else if (state.expandedBookIds.indexOf(state.activeBookId) !== -1) {
                var children = activeNode.querySelector(':scope > .tree-children');
                var arrow = activeNode.querySelector('.tree-arrow');
                if (children) {
                    pending.push(loadBookStructure(state.activeBookId, children).then(function() {
                        if (stale()) return;
                        children.classList.add('open');
                        if (arrow) arrow.classList.add('expanded');
                    }));
                }
            }
        }
    }

    // 4. The tree's own scroll position: immediately (reasonable while the
    //    async reveals are pending) and, for tab restores, again once
    //    they have all landed -- EXCEPT when an active-heading reveal was
    //    scheduled above (step 3). In that case revealTOCHeadingForSlide
    //    (inside `pending`) already scrolled the pane to center the
    //    highlighted heading via scrollElInPane, which is the real target
    //    position; state.scrollTop is only the pane's scroll position
    //    *before* that heading was ever highlighted (last capture), so
    //    reapplying it here would silently undo the centering the instant
    //    it happened -- highlighted heading, but pane scrolled back to
    //    the stale spot. Only fall back to the raw scrollTop replay when
    //    there's no heading reveal to defer to (e.g. expanded books with
    //    nothing highlighted).
    var hasHeadingReveal = (state.activeHeadingId != null || state.activeHeadingSlide != null);
    if (state.scrollTop != null) root.scrollTop = state.scrollTop;
    return Promise.all(pending).then(function() {
        if (stale()) return;
        if (opts.exactScroll && state.scrollTop != null && !hasHeadingReveal) root.scrollTop = state.scrollTop;
    });
}

function renderBookTree() {
    var savedState = captureTreeState(bookTree);
    bookTree.innerHTML = '';
    if (books.length === 0) {
        bookTree.innerHTML = '<div class="empty-msg">لا توجد كتب في المجلد. أضف ملفات HTML إلى مجلد books ثم اضغط "تحديث المكتبة".</div>';
        return;
    }

    var groups = sortBookGroups(groupBooksByVolume(books), currentSortMode);
    groups.forEach(function(g) {
        var node = g.isGroup ? createVolumeGroupNode(g.books) : createTreeNode(g.books[0]);
        // Stash the collation key on the rendered node so the letter jump
        // bar reads the same value the sort used, instead of recomputing
        // it from `books` and risking a mismatch with what's on screen.
        node.dataset.sortKey = arSortKey(groupSortLabel(g));
        bookTree.appendChild(node);
    });
    restoreTreeState(bookTree, savedState);
    renderLetterBar();
}

// ── Focus mode ──
// Dedicates the whole sidebar pane to a single book: its title and TOC
// only, every other book hidden from view. Triggered explicitly via the
// ↳ icon next to a book (never by the existing click-to-expand
// Tracks which TOC heading is currently highlighted (.active-heading),
// scoped to one pane's tree root. #book-tree and #cat-tree each need
// their own independent tracker: the .tree-heading markup/classes are
// shared between panes (same createTreeNode/renderStructureContainer
// code), but a heading clicked in #cat-tree previously never highlighted
// at all -- the single global tracker this replaces only ever looked
// inside #book-tree (bookTree.querySelector), so highlighting silently
// failed for every click made in #cat-tree.
function makeActiveHeadingTracker(root) {
    var currentId = null;
    function setActive(headingId) {
        if (currentId) {
            var prev = root.querySelector('.tree-heading[data-heading-id="' + currentId + '"]');
            if (prev) prev.classList.remove('active-heading');
        }
        currentId = headingId;
        var heading = root.querySelector('.tree-heading[data-heading-id="' + headingId + '"]');
        if (heading) heading.classList.add('active-heading');
    }
    function clear() {
        if (currentId) {
            var prev = root.querySelector('.tree-heading[data-heading-id="' + currentId + '"]');
            if (prev) prev.classList.remove('active-heading');
        }
        currentId = null;
    }
    return {
        setActive: setActive,
        clear: clear,
        get currentId() { return currentId; }
    };
}

// interaction, which continues to work exactly as before, unchanged).
// While active, the toc-search-box (تصفية) filters within this book's
// TOC only, since every other node is already hidden — no code change
// needed there, filtering an already-narrowed tree is its normal behavior.
// Focus mode is pane-aware: #book-tree (main) and #cat-tree (categories
// curtain) each get their OWN controller, own breadcrumb, own hidden
// state, and own ui_state.json key. Triggering focus mode from a book
// node inside #cat-tree must never touch #book-tree's DOM/breadcrumb,
// and vice versa -- previously this was hardcoded to #book-tree only,
// which is why focus mode entered from the categories curtain incorrectly
// opened in the main pane below it.
function makeFocusController(root, breadcrumb, breadcrumbBack, breadcrumbTitle, storageKey, headingTracker) {
    var focusedBookId = null;

    function enter(bookId, bookTitle) {
        focusedBookId = bookId;

        // Top-level children of the tree root are either plain .tree-node
        // (ungrouped books), .volume-group wrappers (multi-volume sets), or
        // -- in #cat-tree only -- .cat-group wrappers (author/category
        // folders) that nest their own .tree-node/.volume-group children
        // one level deeper still. #book-tree has no .cat-group, so this
        // selector simply matches nothing extra there and behaves exactly
        // as before; #cat-tree needed the extra branch, which is the actual
        // fix for focus mode not hiding siblings inside the curtain.
        root.querySelectorAll(':scope > .tree-node, :scope > .volume-group, :scope > .cat-group, :scope > .cat-author-divider').forEach(function(topNode) {
            if (topNode.classList.contains('cat-author-divider')) {
                // A plain section divider with no book of its own — always
                // hide it in focus mode, same as the earlier "unassigned"
                // hidden regions.
                topNode.classList.toggle('focus-hidden', true);
                return;
            }
            if (topNode.classList.contains('cat-group')) {
                var matchInGroup = !!topNode.querySelector('.tree-node[data-book-id="' + bookId + '"]');
                topNode.classList.toggle('focus-hidden', !matchInGroup);
                return;
            }
            var isMatch = topNode.classList.contains('tree-node')
                ? String(topNode.dataset.bookId) === String(bookId)
                : !!topNode.querySelector('.tree-node[data-book-id="' + bookId + '"]');
            topNode.classList.toggle('focus-hidden', !isMatch);
        });

        // Within the matching .cat-group (if any), the same "hide every
        // sibling top-level item that isn't the focused book" rule applies
        // one level deeper, to its .cat-group-children — mirroring exactly
        // what the block above just did at the root level. Also force the
        // group open (it starts collapsed) and clear its own `hidden`
        // class, since a book buried in a collapsed group is invisible
        // even once focus-hidden is correctly toggled.
        var focusedNode = root.querySelector('.tree-node[data-book-id="' + bookId + '"]');
        var catGroupAncestor = focusedNode && focusedNode.closest('.cat-group');
        if (catGroupAncestor) {
            var groupChildrenWrap = catGroupAncestor.querySelector('.cat-group-children');
            if (groupChildrenWrap) {
                groupChildrenWrap.classList.remove('hidden');
                var arrow = catGroupAncestor.querySelector('.cat-group-arrow');
                if (arrow) arrow.textContent = '−';
                groupChildrenWrap.querySelectorAll(':scope > .tree-node, :scope > .volume-group').forEach(function(topNode) {
                    var isMatch = topNode.classList.contains('tree-node')
                        ? String(topNode.dataset.bookId) === String(bookId)
                        : !!topNode.querySelector('.tree-node[data-book-id="' + bookId + '"]');
                    topNode.classList.toggle('focus-hidden', !isMatch);
                });
            }
        }

        // If the focused book lives inside a volume-group, expand that one
        // group and hide its other volumes too — focus mode means "just
        // this one book", so sibling volumes shouldn't remain visible.
        var groupAncestor = focusedNode && focusedNode.closest('.volume-group');
        if (groupAncestor) {
            if (groupAncestor._setExpanded) groupAncestor._setExpanded(true);
            groupAncestor.querySelectorAll('.tree-node').forEach(function(n) {
                n.classList.toggle('focus-hidden', String(n.dataset.bookId) !== String(bookId));
            });
        }

        breadcrumbTitle.textContent = bookTitle;
        breadcrumb.classList.remove('hidden');

        uiStateSet(storageKey, bookId);

        // Auto-expand this book's TOC and open its content, exactly as a
        // normal click on its toggle would, so focus mode is immediately
        // useful rather than requiring a second click to see anything.
        // Historical note: this alreadyHandled/tocRevealPending guard
        // originally existed to avoid a same-tick collision between the
        // old restoreLastSession() and restoreFocusMode(), which always
        // ran back to back on page load. With reading_tabs restore
        // (loadRestoredTabContent, called from restoreTabsFromServer),
        // restoreFocusMode() is now only reached as a legacy fallback
        // precisely when there was NO tab content to restore in the same
        // tick (see the DOMContentLoaded handler), so that specific
        // collision can no longer happen via page-load restore. Left in
        // place regardless -- it's cheap, and removing it on the
        // assumption that its one known trigger is now unreachable is
        // riskier than keeping a guard that's simply inert most of the
        // time.
        var node = root.querySelector('.tree-node[data-book-id="' + bookId + '"]');
        if (node) {
            var toggle = node.querySelector('.tree-toggle');
            var children = node.querySelector('.tree-children');
            var alreadyHandled = children && (children.classList.contains('open') || node.dataset.tocRevealPending === '1');
            if (toggle && children && !alreadyHandled) {
                toggle.click();
            }
        }
    }

    function exit() {
        var previouslyFocusedBookId = focusedBookId;
        focusedBookId = null;
        root.querySelectorAll(':scope > .tree-node, :scope > .volume-group, :scope > .cat-group, :scope > .cat-author-divider').forEach(function(node) {
            node.classList.remove('focus-hidden');
        });
        root.querySelectorAll('.cat-group-children > .tree-node, .cat-group-children > .volume-group').forEach(function(node) {
            node.classList.remove('focus-hidden');
        });
        root.querySelectorAll('.volume-group .tree-node').forEach(function(node) {
            node.classList.remove('focus-hidden');
        });
        breadcrumb.classList.add('hidden');
        breadcrumbTitle.textContent = '';
        uiStateSet(storageKey, null);

        // Clear the active tab's focusState if it was tracking THIS
        // controller's focus (team decision: focus mode is per-tab).
        // Guarded by storageKey match so exiting the OTHER pane's focus
        // controller doesn't wipe this tab's unrelated focusState.
        var activeTabFS = getActiveTab().focusState;
        if (activeTabFS && activeTabFS.pane === (storageKey === UI_STATE_FOCUS_MAIN_KEY ? 'main' : 'cat')) {
            getActiveTab().focusState = null;
        }

        // Scroll the tree pane back to wherever focus mode was showing,
        // rather than leaving the person at whatever scroll position the
        // pane happened to be at (typically the top) — same idea as
        // revealBookGroupIfCollapsed/scrollIntoView elsewhere in this
        // file. Prefer the highlighted heading if one is currently set
        // (the person was looking at a specific chapter), falling back
        // to the book node itself when there's no heading highlighted.
        if (previouslyFocusedBookId) {
            var activeHeadingId = headingTracker ? headingTracker.currentId : null;
            var headingEl = activeHeadingId
                ? root.querySelector('.tree-heading[data-heading-id="' + activeHeadingId + '"]')
                : null;
            // Guard against a stale activeHeadingId pointing at a
            // heading that belongs to some other book (e.g. the person
            // clicked around before ever entering focus mode) — only
            // trust it here if it's actually nested under the book being
            // exited.
            var headingBelongsToBook = headingEl && headingEl.closest('.tree-node[data-book-id="' + previouslyFocusedBookId + '"]');
            if (headingBelongsToBook) {
                headingEl.scrollIntoView({ block: 'center' });
            } else {
                var bookNode = root.querySelector('.tree-node[data-book-id="' + previouslyFocusedBookId + '"]');
                if (bookNode) {
                    revealBookGroupIfCollapsed(bookNode);
                    bookNode.scrollIntoView({ block: 'center' });
                }
            }
        }
    }

    function restore() {
        var savedId = uiStateGet(storageKey, null);
        if (savedId === null || savedId === undefined) return;
        var book = books.find(function(b) { return String(b.id) === String(savedId); });
        if (!book) return; // book may have been removed since — just skip silently
        enter(book.id, book.title);
    }

    breadcrumbBack.addEventListener('click', function() {
        exit();
        if (typeof scheduleTabsSave === 'function') scheduleTabsSave(); // leaving focus mode is per-tab state
    });

    return { enter: enter, exit: exit, restore: restore };
}

var mainActiveHeading = makeActiveHeadingTracker(bookTree);
var catActiveHeading = makeActiveHeadingTracker(catTree);

// Picks the right heading tracker for a node/element based on which pane
// it's actually sitting in at call time (shared markup between panes, so
// this can't be decided at creation time) — same pattern as
// focusControllerFor below.
function activeHeadingTrackerFor(el) {
    return (el && el.closest('#cat-tree')) ? catActiveHeading : mainActiveHeading;
}

var focusBreadcrumb = document.getElementById('focus-breadcrumb');
var focusBreadcrumbBack = document.getElementById('focus-breadcrumb-back');
var focusBreadcrumbTitle = document.getElementById('focus-breadcrumb-title');
var mainFocus = makeFocusController(bookTree, focusBreadcrumb, focusBreadcrumbBack, focusBreadcrumbTitle, UI_STATE_FOCUS_MAIN_KEY, mainActiveHeading);

var catFocusBreadcrumb = document.getElementById('cat-focus-breadcrumb');
var catFocusBreadcrumbBack = document.getElementById('cat-focus-breadcrumb-back');
var catFocusBreadcrumbTitle = document.getElementById('cat-focus-breadcrumb-title');
var catFocus = makeFocusController(catTree, catFocusBreadcrumb, catFocusBreadcrumbBack, catFocusBreadcrumbTitle, 'last_focused_book_cat', catActiveHeading);

// Picks the right controller for a book node based on which pane it's
// actually sitting in at call time (nodes are reused/shared markup
// between panes, so this can't be decided at creation time).
function focusControllerFor(node) {
    return (node && node.closest('#cat-tree')) ? catFocus : mainFocus;
}

// Focus mode dedicates the pane to a single book, so both sort controls
// lose their meaning there (nothing to order, nothing to jump between).
// Only the MAIN pane's controls are touched -- #cat-tree has no sort bar.
function setSortBarVisible(visible) {
    if (bookSortBar) bookSortBar.classList.toggle('hidden', !visible);
}

function enterFocusMode(bookId, bookTitle) {
    mainFocus.enter(bookId, bookTitle);
    setSortBarVisible(false);
}

function exitFocusMode() {
    mainFocus.exit();
    setSortBarVisible(true);
}

function restoreFocusMode() {
    mainFocus.restore();
    // restore() may or may not have re-entered focus mode (it depends on
    // whether a focused book was persisted). Rather than duplicate that
    // decision, read the breadcrumb it drives: visible breadcrumb ==
    // focus mode active == sort controls should be hidden.
    if (focusBreadcrumb) {
        setSortBarVisible(focusBreadcrumb.classList.contains('hidden'));
    }
}

function createTreeNode(book, isGroupChild) {
    var node = document.createElement('div');
    node.className = 'tree-node';
    node.dataset.bookId = book.id;

    var toggle = document.createElement('div');
    toggle.className = 'tree-toggle';

    var arrow = document.createElement('span');
    arrow.className = isGroupChild ? 'tree-arrow tree-arrow-child' : 'tree-arrow';
    arrow.textContent = isGroupChild ? '◂' : '-';

    var label = document.createElement('span');
    label.className = 'tree-label';
    label.textContent = book.title;
    if (book.author) {
        label.title = book.author;
    }

    var dbIndicator = document.createElement('span');
    dbIndicator.className = 'db-indicator';
    if (book.has_db) {
        dbIndicator.textContent = '\ud83d\udcda';
        dbIndicator.title = 'قاعدة بيانات مرتبطة';
    } else {
        dbIndicator.textContent = '\u274c';
        dbIndicator.title = 'لا توجد قاعدة بيانات';
        dbIndicator.style.opacity = '0.5';
    }

    var embedIndicator = document.createElement('span');
    embedIndicator.className = 'embed-indicator';
    if (book.has_embeddings) {
        embedIndicator.textContent = '●';
        embedIndicator.title = 'التمثيلات الدلالية مكتملة (' + book.embedded_slides + '/' + book.total_slides + ' صفحة)';
    } else if (book.embedded_slides > 0) {
        embedIndicator.textContent = '◑';
        embedIndicator.style.opacity = '0.4';
        embedIndicator.title = 'تمثيلات دلالية جزئية (' + book.embedded_slides + '/' + book.total_slides + ' صفحة) — اضغط "تمثيلات" لاستكمالها';
    } else {
        embedIndicator.textContent = '○';
        embedIndicator.style.opacity = '0.4';
        embedIndicator.title = 'لا توجد تمثيلات دلالية — اضغط "تمثيلات" لبنائها';
    }

    // Same glyph in both states (unlike db-indicator's 📚/❌ split) --
    // full opacity when linked, faded when not -- same fade-only pattern
    // embed-indicator already uses for its ◑/○ partial/empty states.
    var pdfIndicator = document.createElement('span');
    pdfIndicator.className = 'pdf-indicator';
    pdfIndicator.textContent = '\ud83d\udcc4'; // 📄
    if (book.has_pdf_link) {
        pdfIndicator.title = 'الملف المصور مرتبط';
    } else {
        pdfIndicator.style.opacity = '0.5';
        pdfIndicator.title = 'لا يوجد ملف مصور مرتبط';
    }

    var focusIcon = document.createElement('span');
    focusIcon.className = 'focus-trigger';
    focusIcon.textContent = '↳';
    focusIcon.title = 'التركيز على هذا الكتاب فقط';
    focusIcon.addEventListener('click', function(e) {
        e.stopPropagation();
        var pane = (node && node.closest('#cat-tree')) ? 'cat' : 'main';
        focusControllerFor(node).enter(book.id, book.title);
        // Record on the active tab so switching away and back restores
        // this exact focus view (team decision: focus mode is per-tab).
        getActiveTab().focusState = { pane: pane, bookId: book.id, bookTitle: book.title };
    });

    toggle.appendChild(arrow);
    toggle.appendChild(label);
    toggle.appendChild(dbIndicator);
    toggle.appendChild(embedIndicator);
    toggle.appendChild(pdfIndicator);
    toggle.appendChild(focusIcon);
    node.appendChild(toggle);

    var children = document.createElement('div');
    children.className = 'tree-children';
    node.appendChild(children);

    var loaded = false;

    attachOpenTrigger(toggle, function(e) {
        // Open/loaded state is read from the DOM, not closure variables:
        // restoreTreeState and resetTreeToFresh open and close TOCs from
        // outside this closure (per-tab state restore), and closure flags
        // would drift out of sync with what is on screen -- e.g. a
        // restored-open TOC needing two clicks to collapse.
        var isLoaded = loaded || children.childElementCount > 0;
        // While the TOC filter is showing results, a plain book click only
        // opens the book in the reader: the filtered tree is left as is.
        var inFilterView = tocFilterShowingResults && !isNewTabClick(e) && !node.closest('#cat-tree');
        if (inFilterView) {
            // no TOC load/toggle here
        } else if (!isLoaded) {
            loadBookStructure(book.id, children).then(function() {
                loaded = true;
                children.classList.add('open');
                arrow.classList.add('expanded');
            });
        } else {
            var nowOpen = !children.classList.contains('open');
            children.classList.toggle('open', nowOpen);
            arrow.classList.toggle('expanded', nowOpen);
        }

        var wantsNewTab = isNewTabClick(e);
        // Pane detection via .closest('#cat-tree'), same pattern as
        // activeHeadingTrackerFor/focusControllerFor -- needed in BOTH
        // branches below now (originally only computed for the newTab
        // case -- see createVolumeGroupNode's matching handler for the
        // full reasoning on why this matters for a #cat-tree click).
        var sourceRoot = node.closest('#cat-tree') ? catTree : bookTree;
        // Original behavior: only re-open if this node wasn't already the
        // active one (avoids a redundant reload on repeat clicks). That
        // guard only makes sense for the in-place case -- a new-tab
        // request should always open a fresh tab regardless of whether
        // this book happens to already be showing in the current tab.
        if (wantsNewTab) {
            openBook(book.id, null, { newTab: true, sourceRoot: sourceRoot });
        } else if (!node.classList.contains('active')) {
            document.querySelectorAll('.tree-node.active').forEach(function(n) { n.classList.remove('active'); });
            node.classList.add('active');
            openBook(book.id, null, { newTab: false, skipTreeHighlight: true, sourceRoot: sourceRoot });
            if (inFilterView) noteTocFilterOpen(book.id, null, null, node);
        }
    });

    return node;
}

// Resolves with the fetched headings themselves (not just void), so
// callers that need to act on THIS book's structure right after — like
// revealTOCHeadingForSlide's highlightAndScroll — can use the resolved
// value directly instead of reading back the shared `currentBookStructure`
// global, which is racy: #book-tree and #cat-tree can each have their own
// (possibly different) book mid-fetch at the same time (restoreTreeState's
// step 2 alone can fire one loadBookStructure per expanded sibling book,
// on top of whichever book each pane's active-book reveal is fetching),
// and every one of those in-flight fetches writes to the same global on
// resolve — whichever settles last "wins" for ALL of them, regardless of
// which call actually needed which book's data. That's exactly what was
// causing curtain highlights to silently fail to apply (a stale/foreign
// currentBookStructure has no headings matching this book's slide numbers,
// so highlightAndScroll's match search comes back empty) and raised the
// (unfounded, but understandably suspected) worry of cross-pane bleed.
function loadBookStructure(bookId, container) {
    return fetch('/api/books/' + bookId + '/structure')
        .then(function(res) { return res.json(); })
        .then(function(headings) {
            // currentBookStructure is the ACTIVE TAB's structure. Only
            // adopt this fetch if it is for that tab's own book: restoring
            // a tab's tree fires one fetch per expanded sibling book, and
            // each of those used to overwrite the tab's structure with a
            // different book's headings.
            if (String(bookId) === String(currentBookId)) currentBookStructure = headings;
            renderStructureContainer(bookId, container, headings);
            return headings;
        })
        .catch(function(err) {
            renderStructureContainer(bookId, container, []);
            return [];
        });
}

function renderStructureContainer(bookId, container, headings) {
    container.innerHTML = '';

    // Admin actions (import/link buttons) are book-management operations
    // that belong in the main pane only. #cat-tree is a browse-only view
    // of the library by category, so these rows must not be mirrored
    // there -- container is the specific .tree-children div being filled
    // in, so this checks which pane it's actually sitting in right now.
    var isCatPane = !!container.closest('#cat-tree');

    if (!isCatPane) {
        var actionRow = document.createElement('div');
        actionRow.className = 'tree-actions';

        // ── Row 1: Import buttons ──
        var importLine = document.createElement('div');
        importLine.className = 'tree-action-line';

        var importRow = document.createElement('div');
        importRow.className = 'tree-import-toc';
        importRow.dataset.action = 'import-shamela';
        if (libraryOpsBusy) importRow.classList.add('action-disabled');
        importRow.textContent = '⤓ استيراد الفهرس من الشاملة';
        importRow.title = 'يجلب فهرس الفصول/الأبواب الكامل من shamela.ws ويربطه بصفحات هذا الكتاب';
        importRow.addEventListener('click', function(e) {
            e.stopPropagation();
            runShamelaImport(bookId, container);
        });
        importLine.appendChild(importRow);

        var importLocalRow = document.createElement('div');
        importLocalRow.className = 'tree-import-toc';
        importLocalRow.dataset.action = 'import-local';
        if (libraryOpsBusy) importLocalRow.classList.add('action-disabled');
        importLocalRow.textContent = '⤓ استيراد الفهرس محليًّا';
        importLocalRow.title = 'يقرأ فهرس الكتاب من ملف HTML محفوظ محلياً في مجلد toc بجانب app.py';
        importLocalRow.addEventListener('click', function(e) {
            e.stopPropagation();
            runLocalImport(bookId, container);
        });
        importLine.appendChild(importLocalRow);
        actionRow.appendChild(importLine);

        // ── Row 2: Upload buttons ──
        var uploadLine = document.createElement('div');
        uploadLine.className = 'tree-action-line';

        var linkDbRow = document.createElement('div');
        linkDbRow.className = 'tree-import-toc';
        linkDbRow.dataset.action = 'link-db';
        linkDbRow.textContent = '📎 ربط قاعدة البيانات';
        linkDbRow.title = 'رفع ملف .db يدوياً لربطه بهذا الكتاب';
        linkDbRow.addEventListener('click', function(e) {
            e.stopPropagation();
            uploadDbFile(bookId, container);
        });
        uploadLine.appendChild(linkDbRow);

        var linkTocRow = document.createElement('div');
        linkTocRow.className = 'tree-import-toc';
        linkTocRow.dataset.action = 'link-toc';
        if (libraryOpsBusy) linkTocRow.classList.add('action-disabled');
        linkTocRow.textContent = '📎 ربط ملف الفهرس';
        linkTocRow.title = 'رفع ملف HTML للفهرس يدوياً واستيراد الفهرس منه مباشرةً';
        linkTocRow.addEventListener('click', function(e) {
            e.stopPropagation();
            uploadTocFile(bookId, container);
        });
        uploadLine.appendChild(linkTocRow);
        actionRow.appendChild(uploadLine);

        // ── Row 3: Linked PDF ("الملف المصور") ──
        // A typed absolute path, not a file upload like link-db/link-toc
        // above -- these PDFs already exist on disk (potentially large)
        // and are only referenced, never copied. See set_pdf_link_route
        // in app.py.
        var pdfLine = document.createElement('div');
        pdfLine.className = 'tree-action-line';

        var linkPdfRow = document.createElement('div');
        linkPdfRow.className = 'tree-import-toc';
        linkPdfRow.dataset.action = 'link-pdf';
        linkPdfRow.textContent = '📎 ربط الملف المصور';
        linkPdfRow.title = 'إدخال المسار المطلق لملف PDF الخاص بالنسخة المصورة من هذا الكتاب';
        linkPdfRow.addEventListener('click', function(e) {
            e.stopPropagation();
            promptPdfLink(bookId, container);
        });
        pdfLine.appendChild(linkPdfRow);
        actionRow.appendChild(pdfLine);

        container.appendChild(actionRow);
    }

    if (!headings || headings.length === 0) {
        var empty = document.createElement('div');
        empty.className = 'empty-msg';
        empty.style.padding = '8px';
        empty.style.fontSize = '0.85rem';
        empty.textContent = 'لا يوجد فهرس لهذا الكتاب';
        container.appendChild(empty);
        return;
    }

    headings.forEach(function(h) {
        var div = document.createElement('div');
        div.className = 'tree-heading level-' + h.level;
        div.dataset.headingId = h.id;
        div.textContent = h.text;
        // This click is the ONLY thing that sets the highlight during a
        // live session — it stays frozen here even if the user keeps
        // scrolling past other headings afterward. See
        // revealTOCHeadingForSlide's comment for why that's intentional
        // and what happens instead on reopening the app.
        attachOpenTrigger(div, function(e) {
            e.stopPropagation();
            var wantsNewTab = isNewTabClick(e);
            // Pane detection via .closest('#cat-tree'), same pattern used
            // elsewhere -- needed for newTab's tree highlight to land in
            // the right pane (see createVolumeGroupNode's matching
            // handler for the full reasoning). Only matters when
            // wantsNewTab is true; skipTreeHighlight already covers the
            // in-place case correctly regardless of sourceRoot.
            var sourceRoot = div.closest('#cat-tree') ? catTree : bookTree;
            openBook(bookId, h.anchor ? { type: 'anchor', value: h.anchor, slideHint: h.slide_number } : { type: 'slide', value: h.slide_number }, { newTab: wantsNewTab, skipTreeHighlight: true, sourceRoot: sourceRoot, seedHeading: wantsNewTab ? h : null });
            // A new-tab open shouldn't steal the highlight away from
            // whatever's still showing in the tab the user stayed on.
            if (!wantsNewTab) activeHeadingTrackerFor(div).setActive(h.id);
            if (!wantsNewTab && tocFilterShowingResults && !div.closest('#cat-tree')) {
                noteTocFilterOpen(bookId, h.id, h.slide_number, div.closest('.tree-node'));
            }
        });
        container.appendChild(div);
    });

    // A re-render (a second fetch for the same book, e.g. focus mode or a
    // restore racing another load) wipes the .active-heading class even
    // though the tracker still knows the id -- the "highlight flashes then
    // vanishes" failure. Re-apply it from the tracker.
    var tracker = activeHeadingTrackerFor(container);
    if (tracker.currentId != null) {
        var kept = container.querySelector('.tree-heading[data-heading-id="' + tracker.currentId + '"]');
        if (kept) kept.classList.add('active-heading');
    }
}

// ── Session-restore TOC reveal ──
// On a normal page reload (loadRestoredTabContent, called from
// restoreTabsFromServer) or a restored focus mode (restoreFocusMode/
// enterFocusMode), the book itself was already being reopened at a
// remembered slide/scroll position, but the *chapter
// heading* in the right-pane tree that corresponds to that position was
// never expanded to, highlighted, or scrolled into view — landing back
// on a book gave no clue where within its TOC you actually were. This
// closes that gap by reusing the exact same building blocks a manual
// click already uses (loadBookStructure to populate + open the TOC,
// activeHeadingTrackerFor's tracker to highlight — see below), just
// driven programmatically from a remembered slide number instead of a
// click event, plus a scrollIntoView on the heading itself, which no
// click-driven path needed before since the person had just clicked
// something already on screen.
//
// "Nearest heading" is computed fresh from the book's structure every
// time (rather than saved alongside the session) so it's always accurate
// even if the TOC was imported/changed after the session was saved, and
// so saveSession() itself stays untouched — it already runs on every
// scroll tick, and fetching /structure that often would be wasteful.
//
// Deliberate consequence, worth being explicit about: the TOC highlight
// is NOT kept in sync with scrolling during a live session — clicking a
// heading (below) is the only thing that ever sets it, so it stays frozen
// on whatever was last clicked even if you then scroll on for 20 pages
// through several more headings without clicking any of them. Only THIS
// function (run once, on reopening) ever recomputes the highlight from
// where you actually are, using the slideNumber saveSession() kept
// updating from live scroll position the whole time. So on reopening you
// will see the heading nearest your real scroll position at the moment
// you left, not the one that was highlighted (unchanged) throughout the
// session — restoring actual reading position, not stale click-state.
// That's intentional, not a bug: for "pick up where you left off," actual
// position is the more honest answer than a frozen last-clicked heading.
//
// root defaults to #book-tree (the page-load restore call in
// loadRestoredTabContent never passes one, since that path is
// main-pane-only -- #cat-tree has no persisted reading position of its
// own). restoreTreeState passes root
// explicitly so this same function also works for #cat-tree restoration
// after a curtain rebuild — every DOM query below and the highlight
// tracker it updates must stay pane-scoped to whichever root was passed,
// or a curtain restore would silently operate on #book-tree instead (this
// happened before root was threaded through: restoration stalled at the
// book/part title, since bookTree.querySelector() found nothing for a
// book that only existed in #cat-tree).
// Returns a Promise (settles when the reveal has been applied or abandoned).
// isStale (optional): () => bool; a stale reveal changes nothing.
function revealTOCHeadingForSlide(bookId, slideNumber, root, headingId, isStale) {
    root = root || bookTree;
    isStale = isStale || function() { return false; };
    var node = root.querySelector('.tree-node[data-book-id="' + bookId + '"]');
    if (!node) return Promise.resolve();
    var arrow = node.querySelector('.tree-arrow');
    var children = node.querySelector('.tree-children');
    if (!children) return Promise.resolve();

    // Marked synchronously, the instant this function is called — unlike
    // the 'open' class, which (on a first-ever load) only gets added once
    // loadBookStructure's fetch resolves, i.e. asynchronously. Without a
    // synchronous marker, enterFocusMode (which could run right after
    // this, same tick, in the legacy-fallback branch of the
    // DOMContentLoaded handler — see its own comment for when that
    // branch is actually reached now) would see 'open' as still absent,
    // conclude the TOC wasn't opened yet, and fire its own toggle.click()
    // — triggering a second, colliding loadBookStructure call that
    // rebuilds the whole heading list from scratch and wipes out the
    // highlight this function just set, a fraction of a second after it
    // appeared (the exact flash-then-disappear this comment is guarding
    // against).
    node.dataset.tocRevealPending = '1';

    function highlightAndScroll(headings) {
        if (isStale()) return;
        if (!headings || !headings.length) return;
        // Exact id match first — always correct when it hits, since ids
        // are stable across an ordinary re-render and only change if the
        // book was actually reprocessed. Only when that misses (id gone,
        // or no id was ever captured) do we fall back to "nearest heading
        // at-or-before the saved slide", which is an approximation and
        // can land one heading off when several sit close together or
        // share a slide number — that's the "wrong adjacent sub-heading"
        // failure mode this id-first path exists to avoid.
        var match = null;
        if (headingId != null) {
            match = headings.find(function(h) { return String(h.id) === String(headingId); }) || null;
        }
        if (!match) {
            // Headings arrive sorted by slide_number (see
            // /api/books/<id>/structure) — the nearest one at-or-before
            // the saved slide is simply the last entry whose
            // slide_number doesn't exceed it.
            for (var i = 0; i < headings.length; i++) {
                if (headings[i].slide_number <= slideNumber) {
                    match = headings[i];
                } else {
                    break;
                }
            }
        }
        if (!match) return;
        // Pane-scoped tracker, resolved from root itself. This used to go
        // through a setActiveHeading() wrapper hardcoded to
        // mainActiveHeading — removed once this function itself became
        // pane-aware, since keeping it would have silently updated the
        // wrong pane's highlight on a #cat-tree call, exactly the bug this
        // root parameter exists to prevent.
        (root === catTree ? catActiveHeading : mainActiveHeading).setActive(match.id);
        var headingEl = root.querySelector('.tree-heading[data-heading-id="' + match.id + '"]');
        if (headingEl) {
            scrollElInPane(root, headingEl, 'center');
        }
    }

    if (children.classList.contains('open') || children.children.length) {
        // TOC already loaded (open or not) for this node — reuse
        // currentBookStructure if it's for this same book, otherwise
        // fall back to a fresh fetch below. Either way, make sure it
        // ends up visibly open here regardless of whatever collapsed/
        // expanded state it happened to be in before this ran.
        children.classList.add('open');
        if (arrow) arrow.classList.add('expanded');
        // currentBookStructure is only safe to reuse here if it actually
        // belongs to THIS book — node.classList.contains('active') alone
        // isn't enough proof, since the global could've been overwritten
        // in the meantime by an unrelated concurrent loadBookStructure
        // fetch for some other book (see loadBookStructure's comment).
        // currentBookId (the book genuinely open in the reader) is the
        // one reliable anchor for "does the cached global match reality".
        if (currentBookStructure && currentBookStructure.length && node.classList.contains('active') && String(currentBookId) === String(bookId) &&
            children.querySelector('.tree-heading[data-heading-id="' + currentBookStructure[0].id + '"]')) {
            highlightAndScroll(currentBookStructure);
            return Promise.resolve();
        }
        return loadBookStructure(bookId, children).then(function(headings) {
            if (isStale()) return;
            children.classList.add('open');
            if (arrow) arrow.classList.add('expanded');
            highlightAndScroll(headings);
        });
    }

    return loadBookStructure(bookId, children).then(function(headings) {
        if (isStale()) return;
        children.classList.add('open');
        if (arrow) arrow.classList.add('expanded');
        highlightAndScroll(headings);
    });
}

// ── Unified navigation gate ──
// STEP 2/3 of the tabs implementation. Every entry point that opens a
// book (book-tree/cat-tree book click, TOC heading click, search-result
// click) goes through this single function instead of calling
// openBookById/navigateToHeading/jumpWithinOrLoad/loadBookContent
// directly.
//
// opts.newTab: true opens the book in a brand-new tab (openNewTab in
// tabs.js), made active immediately, instead of replacing the current
// tab's content. False/omitted preserves the original single-reader
// behavior exactly.
//
// `opts.skipTreeHighlight`: true for calls originating from inside a
// tree node that's already visible/expanded (TOC heading clicks) --
// these must NOT go through openBookById's bookTree-only highlight/
// reveal logic, since openBookById only ever queries #book-tree, which
// is wrong when the click came from #cat-tree, and re-highlighting is
// redundant when the node triggering the click is already shown. This
// preserves the behavior the old navigateToHeading() used to provide
// (jumpWithinOrLoad only, no highlight/reveal) -- that function itself
// is no longer called (superseded by this gate), left defined but
// unused rather than deleted.
//
// Note: when newTab is true, skipTreeHighlight is ignored -- a brand
// new tab always needs the tree highlighted/revealed to match it
// (there's no "already visible" node to rely on, since this is a fresh
// tab, not a click inside an existing expanded one).
//
// opts.sourceRoot: which tree root (bookTree or catTree) to highlight
// when newTab is true. Defaults to bookTree, matching openBookById's
// own long-standing behavior for its non-tree callers (search results,
// etc. -- see openBookById's own comment: it was always designed to
// highlight the MAIN library tree specifically, so the person can see
// where the book lives there, regardless of what triggered the open).
// A tree-node click that already knows its own pane (createTreeNode,
// createVolumeGroupNode) passes its actual root explicitly, so a
// #cat-tree click opening a new tab highlights #cat-tree, not
// #book-tree -- catches a real bug found via later audit: this branch
// originally always hardcoded bookTree, silently failing to highlight
// anything for a #cat-tree-originated new-tab open.
function openBook(bookId, jumpTarget, opts) {
    opts = opts || {};
    if (opts.newTab) {
        openNewTab();               // tabs.js: pushes + activates a fresh empty tab
        // Tab title itself is set by loadBookContent (called at the
        // bottom of this branch), which is the single place that keeps
        // it in sync for every navigation, new-tab or in-place -- see
        // its own comment.
        // A fresh tab has no cached slidesData for this (or any) book, so
        // jumpWithinOrLoad's "already open" fast path can never apply --
        // go straight to a full load, same as openBookById's else-branch,
        // but skip its highlight/reveal work here since we do our own
        // right after (openNewTab already made this tab active; now sync
        // the tree to it explicitly, since there's no visible source node
        // to rely on for a brand-new tab).
        var highlightRoot = opts.sourceRoot || bookTree;
        // A new tab starts fresh: its own copy of the app state, with
        // nothing carried over from the tab it was opened from (that tab
        // keeps its own snapshot, taken by openNewTab). The curtain is
        // extended iff the book was opened from it; both trees reset, and
        // restoreActiveTabTreeState highlights + reveals this book in its
        // pane (and the clicked heading, if any).
        getActiveTab().treeState = {
            root: (highlightRoot === catTree) ? 'cat' : 'main',
            curtainOpen: highlightRoot === catTree,
            main: null,
            cat: null
        };
        // Ctrl+click tabs only: ask renderAllSlides to draw the WHOLE book
        // before scrolling, so the target is guaranteed to be in the DOM
        // when the scroll runs (no dependence on chunk timing). A copy is
        // used so the caller's jumpTarget object is left untouched.
        var newTabJumpTarget = jumpTarget ? Object.assign({}, jumpTarget, { fullLoad: true }) : jumpTarget;
        loadBookContent(bookId, newTabJumpTarget, highlightRoot);
        restoreActiveTabTreeState({ seedHeading: opts.seedHeading || null });
        // loadBookContent's own success handler calls saveSession() ~150ms
        // after content loads, which (via saveTabsToServer) persists this
        // new tab server-side -- no separate save call needed here.
        return;
    }
    if (opts.skipTreeHighlight) {
        jumpWithinOrLoad(bookId, jumpTarget, opts.sourceRoot);
    } else {
        openBookById(bookId, jumpTarget);
    }
}

// ── New-tab trigger ──
// Team decision: Ctrl/Cmd+click opens in a new tab. Middle-click was
// tried and removed -- it didn't fire reliably by clicking the scroll
// wheel in testing, and felt inconvenient even where it did work. No
// icon-based trigger either (declined). Shared so all four entry points
// (book-tree/cat-tree book click, volume-group title, TOC heading
// click, search-result click) interpret the same gesture the same way.
function isNewTabClick(e) {
    return e.ctrlKey || e.metaKey;
}

// Thin wrapper kept (rather than each call site using addEventListener
// directly) so the trigger logic stays in one place if it changes again.
function attachOpenTrigger(el, handler) {
    el.addEventListener('click', handler);
}

// Real <h1-6>/data-type="title" headings carry an anchor inside the page
// itself; headings imported from shamela.ws don't (we only know which
// page they start on), so they fall back to scrolling to that whole page.
function navigateToHeading(bookId, h) {
    var target = h.anchor ? { type: 'anchor', value: h.anchor, slideHint: h.slide_number } : { type: 'slide', value: h.slide_number };
    jumpWithinOrLoad(bookId, target);
}

// If the requested book is already open, just jump to the target within
// it (instant — no network round-trip); otherwise load it fresh.
// sourceRoot (optional): threaded through to loadBookContent's own
// param of the same name, for the else-branch only -- the if-branch
// (same book already showing) doesn't navigate anywhere, so there's no
// new pane context to record.
function jumpWithinOrLoad(bookId, jumpTarget, sourceRoot) {
    if (currentBookId === bookId && currentSlidesData.length) {
        if (!jumpTarget) {
            clearHighlights();
            reader.scrollTop = 0;
            setTimeout(saveSession, 150);
        } else if (jumpTarget.type === 'anchor') {
            scrollToAnchorWhenReady(jumpTarget.value, undefined, jumpTarget.words);
        } else if (jumpTarget.type === 'slide') {
            scrollToSlideWhenReady(jumpTarget.value, undefined, jumpTarget.words);
        }
    } else {
        loadBookContent(bookId, jumpTarget, sourceRoot);
    }
}

// Activates a book's tree node (highlighting it, even while hidden behind
// the search-results panel) and jumps to it. Shared by search-result
// clicks and anything else that needs to open a book from outside the tree.
function openBookById(bookId, jumpTarget) {
    document.querySelectorAll('.tree-node.active').forEach(function(n) { n.classList.remove('active'); });
    var node = bookTree.querySelector('.tree-node[data-book-id="' + bookId + '"]');
    if (node) {
        node.classList.add('active');
        revealBookGroupIfCollapsed(node);
    }
    jumpWithinOrLoad(bookId, jumpTarget, bookTree);
}

// ── Manual DB Upload ──
function uploadDbFile(bookId, container) {
    var input = document.createElement('input');
    input.type = 'file';
    input.accept = '.db';
    input.onchange = function(e) {
        var file = e.target.files[0];
        if (!file) return;

        var form = new FormData();
        form.append('db_file', file);

        var linkRow = container.querySelector('[data-action="link-db"]');
        if (linkRow) {
            linkRow.textContent = 'جارٍ الرفع...';
            linkRow.classList.add('loading');
        }

        fetch('/api/books/' + bookId + '/link_db', {
            method: 'POST',
            body: form
        })
        .then(function(res) { return res.json(); })
        .then(function(data) {
            if (data.status === 'ok') {
                showAppAlert('تم ربط قاعدة البيانات بنجاح');
                loadBooks(); // Refresh to update indicators
                invalidateCatTree();
            } else {
                showAppAlert('خطأ: ' + (data.message || 'فشل في ربط القاعدة'), { isError: true });
            }
        })
        .catch(function(err) {
            showAppAlert('تعذر الاتصال بالخادم', { isError: true });
        })
        .finally(function() {
            if (linkRow) {
                linkRow.textContent = '📎 ربط قاعدة البيانات';
                linkRow.classList.remove('loading');
            }
        });
    };
    input.click();
}

// Opens a native OS "Open File" dialog on the server machine (this app
// runs locally, so server and browser share the same filesystem -- see
// /api/pick_pdf in app.py) instead of asking the user to type an
// absolute path by hand. Falls back to nothing (just shows the error) if
// tkinter isn't available for some reason; it does NOT fall back to
// window.prompt, since a typed path was never the intended UX here.
function promptPdfLink(bookId, container) {
    var linkRow = container.querySelector('[data-action="link-pdf"]');
    if (linkRow) {
        linkRow.textContent = 'جارٍ فتح نافذة الاختيار...';
        linkRow.classList.add('loading');
    }

    fetch('/api/pick_pdf', { method: 'POST' })
        .then(function(res) { return res.json(); })
        .then(function(data) {
            if (data.status === 'cancelled') {
                if (linkRow) {
                    linkRow.textContent = '📎 ربط الملف المصور';
                    linkRow.classList.remove('loading');
                }
                return;
            }
            if (data.status !== 'ok' || !data.path) {
                showAppAlert('تعذر فتح نافذة اختيار الملف: ' + (data.message || ''), { isError: true });
                if (linkRow) {
                    linkRow.textContent = '📎 ربط الملف المصور';
                    linkRow.classList.remove('loading');
                }
                return;
            }
            savePdfLink(bookId, container, data.path);
        })
        .catch(function(err) {
            showAppAlert('تعذر الاتصال بالخادم', { isError: true });
            if (linkRow) {
                linkRow.textContent = '📎 ربط الملف المصور';
                linkRow.classList.remove('loading');
            }
        });
}

function savePdfLink(bookId, container, path) {
    var linkRow = container.querySelector('[data-action="link-pdf"]');
    if (linkRow) {
        linkRow.textContent = 'جارٍ الحفظ...';
        linkRow.classList.add('loading');
    }

    fetch('/api/books/' + bookId + '/pdf_link', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pdf_path: path })
    })
    .then(function(res) { return res.json(); })
    .then(function(data) {
        if (data.status === 'ok') {
            showAppAlert('تم ربط الملف المصور بنجاح');
            loadBooks(); // Refresh to update the pdf-indicator icon
            invalidateCatTree();
            if (bookId === currentBookId) refreshPdfLinkStatus(bookId);
        } else {
            showAppAlert('خطأ: ' + (data.message || 'فشل في ربط الملف'), { isError: true });
        }
    })
    .catch(function(err) {
        showAppAlert('تعذر الاتصال بالخادم', { isError: true });
    })
    .finally(function() {
        if (linkRow) {
            linkRow.textContent = '📎 ربط الملف المصور';
            linkRow.classList.remove('loading');
        }
    });
}

function uploadTocFile(bookId, container) {
    var input = document.createElement('input');
    input.type = 'file';
    input.accept = '.html,.htm';
    input.onchange = function(e) {
        var file = e.target.files[0];
        if (!file) return;

        var linkTocRow = container.querySelector('[data-action="link-toc"]');
        if (linkTocRow) {
            linkTocRow.textContent = 'جارٍ الرفع والاستيراد...';
            linkTocRow.classList.add('loading');
        }
        setLibraryOpsBusy(true);

        var form = new FormData();
        form.append('toc_file', file);

        fetch('/api/books/' + bookId + '/link_toc', {
            method: 'POST',
            body: form
        })
        .then(function(res) {
            return res.json().then(function(data) { return { ok: res.ok, data: data }; });
        })
        .then(function(result) {
            if (!result.ok || result.data.status === 'error') {
                showAppAlert('تعذر استيراد الفهرس:\n' + (result.data.message || 'خطأ غير معروف'), { isError: true });
            } else {
                var d = result.data;
                var msg = 'تم استيراد ' + d.matched + ' من ' + d.total + ' عنصراً من ملف الفهرس المرفوع' +
                    (d.part ? (' (الجزء: ' + d.part + ')') : '') + '.';
                if (d.unmatched > 0) msg += '\n' + d.unmatched + ' عنصراً لم يُطابَق.';
                showAppAlert(msg);
                loadBookStructure(bookId, container);
            }
        })
        .catch(function() {
            showAppAlert('تعذر الاتصال بالخادم.', { isError: true });
        })
        .finally(function() {
            if (linkTocRow) {
                linkTocRow.textContent = '📎 ربط ملف الفهرس';
                linkTocRow.classList.remove('loading');
            }
            setLibraryOpsBusy(false);
        });
    };
    input.click();
}

function runShamelaImport(bookId, container) {
    var input = prompt('أدخل رقم الكتاب على موقع الشاملة (shamela.ws) أو رابط الكتاب كاملاً:\nمثال: 2864 أو https://shamela.ws/book/2864');
    if (!input || !input.trim()) return;

    var importRow = container.querySelector('[data-action="import-shamela"]');
    if (importRow) {
        importRow.textContent = 'جارٍ الاستيراد...';
        importRow.classList.add('loading');
    }
    setLibraryOpsBusy(true);

    fetch('/api/books/' + bookId + '/import_toc', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ shamela_id: input.trim() })
    })
    .then(function(res) {
        return res.json().then(function(data) { return { ok: res.ok, data: data }; });
    })
    .then(function(result) {
        if (!result.ok || result.data.status === 'error') {
            showAppAlert('تعذر الاستيراد:\n' + (result.data.message || 'خطأ غير معروف'), { isError: true });
            if (importRow) { importRow.textContent = '⤓ استيراد الفهرس من الشاملة'; importRow.classList.remove('loading'); }
            return;
        }

        var d = result.data;
        var msg = 'تم استيراد ' + d.matched + ' من ' + d.total + ' عنصراً من فهرس الشاملة' +
            (d.part ? (' (الجزء: ' + d.part + ')') : '') + '.';

        if (d.exact !== undefined && d.synthetic !== undefined) {
            msg += '\n(' + d.exact + ' مطابقة مباشرة بترقيم الصفحة، ' + d.synthetic + ' عبر تموضع تقديري داخل الصفحة)';
        }
        if (d.unmatched > 0) {
            msg += '\n' + d.unmatched + ' عنصراً لم يُطابَق - قد يكون ترقيم الصفحات مختلفاً.';
        }

        showAppAlert(msg);
        loadBookStructure(bookId, container);
    })
    .catch(function(err) {
        showAppAlert('تعذر الاتصال بالخادم أو بموقع الشاملة.', { isError: true });
        if (importRow) { importRow.textContent = '⤓ استيراد الفهرس من الشاملة'; importRow.classList.remove('loading'); }
    })
    .finally(function() {
        setLibraryOpsBusy(false);
    });
}

function runLocalImport(bookId, container) {
    var importLocalRow = container.querySelector('[data-action="import-local"]');
    if (importLocalRow) {
        importLocalRow.textContent = 'جارٍ الاستيراد...';
        importLocalRow.classList.add('loading');
    }
    setLibraryOpsBusy(true);

    fetch('/api/books/' + bookId + '/import_toc_local', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
    })
    .then(function(res) {
        return res.json().then(function(data) { return { ok: res.ok, data: data }; });
    })
    .then(function(result) {
        if (!result.ok || result.data.status === 'error') {
            showAppAlert('تعذر الاستيراد:\n' + (result.data.message || 'خطأ غير معروف'), { isError: true });
            if (importLocalRow) { importLocalRow.textContent = '⤓ استيراد الفهرس محليًّا'; importLocalRow.classList.remove('loading'); }
            return;
        }

        var d = result.data;
        var msg = 'تم استيراد ' + d.matched + ' من ' + d.total + ' عنصراً من الفهرس المحلي' +
            (d.part ? (' (الجزء: ' + d.part + ')') : '') + '.';

        if (d.exact !== undefined && d.synthetic !== undefined) {
            msg += '\n(' + d.exact + ' مطابقة مباشرة بترقيم الصفحة، ' + d.synthetic + ' عبر تموضع تقديري داخل الصفحة)';
        }
        if (d.unmatched > 0) {
            msg += '\n' + d.unmatched + ' عنصراً لم يُطابَق - قد يكون ترقيم الصفحات مختلفاً.';
        }

        showAppAlert(msg);
        loadBookStructure(bookId, container);
    })
    .catch(function(err) {
        showAppAlert('تعذر الاتصال بالخادم.', { isError: true });
        if (importLocalRow) { importLocalRow.textContent = '⤓ استيراد الفهرس محليًّا'; importLocalRow.classList.remove('loading'); }
    })
    .finally(function() {
        setLibraryOpsBusy(false);
    });
}

// ── Per-tab focus mode restore ──
// mainFocus/catFocus are controllers over the two shared trees, so a tab
// switch must exit whatever focus view the previous tab left and enter the
// one (if any) belonging to the tab being switched TO.
function exitAllFocusViews() {
    // exit() on a controller that wasn't focused is a harmless no-op.
    mainFocus.exit();
    catFocus.exit();
    setSortBarVisible(true); // exitFocusMode's other effect, kept in sync manually since we bypass that wrapper here
}

function enterTabFocus(focusState) {
    var controller = (focusState.pane === 'cat') ? catFocus : mainFocus;
    controller.enter(focusState.bookId, focusState.bookTitle);
    if (focusState.pane === 'main') setSortBarVisible(false);
}

// Kept as a thin wrapper for older call sites. NOTE: controller.exit()
// clears the ACTIVE tab's focusState (correct for a real user exit) --
// but here the "exit" is only a view reset, so the tab's focusState is put
// back afterwards. Without this, the first restore silently wiped the
// tab's saved focus mode and the next switch/reload lost it.
function restoreFocusStateForTab(focusState) {
    var tab = getActiveTab();
    exitAllFocusViews();
    if (tab) tab.focusState = focusState || null;
    if (focusState) enterTabFocus(focusState);
}

// ── Per-tab sidebar state: both trees + categories curtain ──
// Governing rule: each tab behaves as if it were the entire app. So a tab
// owns its own copy of
//   { root, curtainOpen, main: <#book-tree snapshot>, cat: <#cat-tree snapshot> }
// (see tabs.js). The two trees are single shared DOM, so switching tabs =
// save the outgoing tab's snapshot, reset the DOM to fresh, apply the
// incoming tab's snapshot. A tab's state is deleted with the tab.

// Accepts the current shape or the legacy {root, snapshot} one (which
// only knew about one tree and reopened the curtain iff root was 'cat').
function normalizeTreeState(ts) {
    if (!ts) return null;
    if (ts.main === undefined && ts.cat === undefined && ts.snapshot !== undefined) {
        var isCat = ts.root === 'cat';
        return { root: isCat ? 'cat' : 'main', curtainOpen: isCat,
                 main: isCat ? null : (ts.snapshot || null), cat: isCat ? (ts.snapshot || null) : null };
    }
    return { root: ts.root === 'cat' ? 'cat' : 'main', curtainOpen: !!ts.curtainOpen,
             main: ts.main || null, cat: ts.cat || null };
}

// The tab's treeState, normalized in place (created if missing).
function getTabTreeState(tab) {
    tab.treeState = normalizeTreeState(tab.treeState) || { root: 'main', curtainOpen: false, main: null, cat: null };
    return tab.treeState;
}

// A tab restore is "in flight" from the moment it starts until its async
// pieces (TOC fetches, heading reveal, cat-tree load) have all landed.
// While in flight the live DOM is only partly the tab's state, so
// capturing it would overwrite the good snapshot with a half-built one.
var treeRestoreToken = 0;
var treeRestoreDoneToken = 0;
function isTreeRestoreInFlight() { return treeRestoreDoneToken !== treeRestoreToken; }

// Saves the ACTIVE tab's sidebar state from the live DOM (both trees and
// the curtain). Call right before leaving a tab, and on every save.
function captureActiveTabTreeState() {
    var tab = getActiveTab();
    if (!tab || !tab.bookId) return;
    if (isScannedTab(tab)) return;      // a scanned tab owns no tree selection (see restoreScannedTabSidebar)
    if (isTreeRestoreInFlight()) return;
    var ts = getTabTreeState(tab);
    ts.curtainOpen = catCurtain.classList.contains('open');
    // While a filter box has text, its tree is contorted by the filter's
    // own forced expansions/hidden nodes (see filterTOCBySearch/
    // filterCatTree) -- that is NOT the tab's real state, so capture the
    // frozen pre-filter snapshot (TOC) or simply leave the last real
    // snapshot untouched (categories, which has none to fall back on)
    // instead of reading the live, filtered DOM. Snapshots must always
    // reflect the tab's real state, never the filtered one.
    ts.main = tab.tocFilterText ? (tab.tocPreFilterTreeState || ts.main) : captureTreeState(bookTree);
    // If #cat-tree isn't built (never opened, or invalidated and mid-
    // reload) its DOM says nothing -- keep what this tab already had.
    if (catTreeLoaded && !tab.catFilterText) ts.cat = captureTreeState(catTree);
}

// Resolves once #cat-tree has real content to restore onto, kicking off
// the load itself when nobody has (a tab with a collapsed curtain still
// owns a cat-tree state that has to be applied to the hidden tree).
function ensureCatTreeLoaded() {
    if (catTreeLoaded) return Promise.resolve();
    if (!catTreeLoadPromise) loadCatTree();
    return catTreeLoadPromise || Promise.resolve();
}

// Applies the ACTIVE tab's sidebar state: focus view, curtain, and both
// trees. Independent of the reader content, so callers invoke it right
// when the tab becomes active. Returns a Promise for when it has settled.
// opts.seedHeading: (new tab opened from a TOC heading) heading to
//   highlight in the fresh tab's tree.
function restoreActiveTabTreeState(opts) {
    opts = opts || {};
    var tab = getActiveTab();
    if (!tab || !tab.bookId) {
        // No book in this tab yet (a just-opened blank tab) -- still
        // reset the three filter boxes to this tab's (empty) text so a
        // lingering value from the previous tab doesn't show.
        if (tab) applyTabFilterBoxes(tab);
        return Promise.resolve();
    }

    if (isScannedTab(tab)) return restoreScannedTabSidebar(tab);

    var token = ++treeRestoreToken;
    var isStale = function() { return token !== treeRestoreToken || tab !== getActiveTab(); };
    var ts = getTabTreeState(tab);
    var fs = tab.focusState;

    exitAllFocusViews();
    tab.focusState = fs; // view reset, not a user exit (see restoreFocusStateForTab)

    resetTreeToFresh(bookTree);
    resetTreeToFresh(catTree);
    mainActiveHeading.clear();
    catActiveHeading.clear();

    // Per-tab curtain: extended tab -> extended, collapsed tab -> collapsed.
    setCatCurtainOpen(ts.curtainOpen);

    var needCat = !!ts.cat || (fs && fs.pane === 'cat');
    var work = [];
    if (ts.main || ts.cat) {
        work.push(restoreTreeState(bookTree, ts.main, { exactScroll: true, isStale: isStale }));
        if (needCat) {
            work.push(ensureCatTreeLoaded().then(function() {
                if (isStale()) return;
                // loadCatTree re-applies whatever the DOM held when it
                // started (the PREVIOUS tab's state); wipe that before
                // applying this tab's own.
                resetTreeToFresh(catTree);
                return restoreTreeState(catTree, ts.cat, { exactScroll: true, isStale: isStale });
            }));
        }
    } else {
        work.push(seedTabTreeFromBook(tab, ts, opts, isStale));
    }

    setTimeout(function() { if (token === treeRestoreToken) treeRestoreDoneToken = token; }, 8000); // never stay "in flight" forever

    return Promise.all(work).then(function() {
        if (isStale()) return;
        // The tree highlight/scroll is derived from the tab's READER
        // position (the original restoreLastSession behavior), after the
        // saved snapshot has been applied so this one wins.
        return revealTabHeadingFromReader(tab, ts, isStale).then(function() {
        if (isStale()) return;
        // Boxes + filters last, once the tree they filter is actually in
        // place -- see applyTabFilterBoxes's own comment.
        applyTabFilterBoxes(tab);
        if (fs) {
            if (fs.pane === 'cat') return ensureCatTreeLoaded().then(function() { return fs; });
        }
        return fs;
        });
    }).then(function(focus) {
        if (isStale()) return;
        if (focus) {
            enterTabFocus(focus);
            tab.focusState = focus;
            // Focus hides sibling nodes, changing the layout -- re-apply
            // the saved scroll positions on top of it.
            if (ts.main && ts.main.scrollTop != null) bookTree.scrollTop = ts.main.scrollTop;
            if (ts.cat && ts.cat.scrollTop != null) catTree.scrollTop = ts.cat.scrollTop;
        }
    }).catch(function(err) {
        console.error('tab tree restore failed:', err);
    }).then(function() {
        if (token === treeRestoreToken) treeRestoreDoneToken = token;
    });
}

// Restores the tree highlight the way the original single-reader restore
// did: from the tab's READER position, not from a saved tree highlight or
// scroll. Finds the heading nearest (at or before) the tab's saved slide,
// marks the tab's book active in the pane it lives in, opens its TOC,
// highlights that heading and centres the tree on it. Runs after the
// snapshot restore so it overrides a missing/stale saved highlight; the
// snapshot's other expanded books are left alone.
function revealTabHeadingFromReader(tab, ts, isStale) {
    if (!tab || !tab.bookId || !tab.scrollPos || tab.scrollPos.slideNumber == null) {
        return Promise.resolve();
    }
    var homeRoot = (ts.root === 'cat') ? catTree : bookTree;
    var prep = (homeRoot === catTree) ? ensureCatTreeLoaded() : Promise.resolve();
    return prep.then(function() {
        if (isStale()) return;
        var node = homeRoot.querySelector('.tree-node[data-book-id="' + tab.bookId + '"]');
        if (!node) return;
        (homeRoot === catTree ? catActiveHeading : mainActiveHeading).clear();
        homeRoot.querySelectorAll('.tree-node.active').forEach(function(n) { n.classList.remove('active'); });
        node.classList.add('active');
        revealBookGroupIfCollapsed(node);
        return revealTOCHeadingForSlide(tab.bookId, tab.scrollPos.slideNumber, homeRoot, null, isStale);
    });
}

// A tab with no saved snapshot (a brand-new tab, or data saved by an older
// build): start fresh, showing only its own book -- highlighted and
// revealed in the pane it lives in, TOC opened at the saved reading
// position when one is known.
function seedTabTreeFromBook(tab, ts, opts, isStale) {
    var homeRoot = (ts.root === 'cat') ? catTree : bookTree;
    var prep = (homeRoot === catTree) ? ensureCatTreeLoaded() : Promise.resolve();
    return prep.then(function() {
        if (isStale()) return;
        var node = homeRoot.querySelector('.tree-node[data-book-id="' + tab.bookId + '"]');
        if (!node) return;
        node.classList.add('active');
        revealBookGroupIfCollapsed(node);
        scrollElInPane(homeRoot, node, 'nearest');
        if (opts.seedHeading) {
            return revealTOCHeadingForSlide(tab.bookId, opts.seedHeading.slide_number, homeRoot, opts.seedHeading.id, isStale);
        }
        if (tab.scrollPos) return revealTOCHeadingForSlide(tab.bookId, tab.scrollPos.slideNumber, homeRoot, null, isStale);
    });
}

// Sets all three filter boxes (sidebar search, TOC filter, categories
// filter) to the given tab's own text and re-applies whatever effect that
// text has -- called once the tree it filters against is actually in
// place (end of restoreActiveTabTreeState's async chain), so a switch/
// reload lands on the tab's filtered view instead of its unfiltered one.
// An empty box's effect is also "re-applied" here (search results panel
// hidden, tree unfiltered), which is what makes a tab with no filter text
// show its tree plain on switch, same as day one.
function applyTabFilterBoxes(tab) {
    // Sidebar search never touches tree expansion, so it's a plain
    // text + results-panel toggle, independent of the tree restore above.
    if (sidebarSearchInput) {
        tab._sbSearchOpen = null; // tree was just rebuilt from the tab's state; nothing left to sync
        sidebarSearchInput.value = tab.sidebarSearchText || '';
        if (sidebarSearchClear) sidebarSearchClear.classList.toggle('hidden', !tab.sidebarSearchText);
        var q = (tab.sidebarSearchText || '').trim();
        if (q.length >= 2 && !isSemanticSearchActive()) performSidebarSearch(q);
        else hideSearchResultsPanel();
    }

    // TOC filter: the tree was just rebuilt to this tab's real
    // (unfiltered) state above, so re-derive the pre-filter snapshot from
    // it if this is the first reapply after a reload (tocPreFilterTreeState
    // itself is never persisted -- see tabs.js) -- Clear still needs
    // something to restore to.
    if (tocSearchInput) {
        tocSearchInput.value = tab.tocFilterText || '';
        if (tocSearchClear) tocSearchClear.classList.toggle('hidden', !tab.tocFilterText);
        if (tab.tocFilterText && !tab.tocPreFilterTreeState) {
            tab.tocPreFilterTreeState = captureTreeState(bookTree);
        }
        filterTOCBySearch();
    }

    // Categories filter: only meaningful once #cat-tree actually has
    // content -- a closed curtain that was never loaded this session just
    // keeps the saved text in the box until it opens.
    if (catSearchInput) {
        catSearchInput.value = tab.catFilterText || '';
        if (catSearchClear) catSearchClear.classList.toggle('hidden', !tab.catFilterText);
        if (catTreeLoaded) filterCatTree((tab.catFilterText || '').trim().toLowerCase(), { preserveExpansion: true });
    }
}

// The PDF pane's DOM (button, pane, splitter) for a tab -- per-tab: option
// 2, team decision. PdfPane is a single physical viewer, so the document
// itself is unloaded here and reloaded by the caller when needed.
function applyTabPdfDom(tab) {
    var pdfBtn = document.getElementById('btn-pdf-toggle');
    var pdfPane = document.getElementById('pdf-pane');
    var pdfSplitterEl = document.getElementById('pdf-layout-splitter');
    if (pdfBtn) pdfBtn.disabled = !tab.pdfLinked;
    if (pdfBtn) pdfBtn.classList.toggle('active-toggle', tab.pdfPaneActive);
    if (pdfPane) pdfPane.classList.toggle('hidden', !tab.pdfPaneActive);
    if (pdfSplitterEl) pdfSplitterEl.classList.toggle('hidden', !tab.pdfPaneActive);
    PdfPane.unload();
}

// ── Tab switch: full DOM restore ──
// Called by tabs.js (renderTabStrip's click handler, and the close
// button's fallback -- but only when closing the currently-active tab;
// closing a background tab does not call this, since the active tab
// itself hasn't changed) after tabs.js already flipped activeTabIndex.
// Per the "each tab behaves exactly like the only reader pane" rule this
// restores everything a fresh page load would: slides, exact scroll
// position, PDF pane, sidebar state (trees + curtain), focus mode.
//
// A tab that hasn't been loaded yet this session (restored from the
// server, only the previously-active one loads eagerly) is fetched via
// loadRestoredTabContent, which lands on the tab's saved scroll position.
// Previously this fell back to loadBookContent(bookId, null), which
// reopened the book from the top and skipped the tree/curtain/focus
// restore entirely.
function switchActiveTabDOM(index) {
    var tab = tabs[index];
    if (!tab) return;

    // Whatever this tab is, the reader area is first handed back from the scanned reader (releasing its PDF).
    if (!isScannedTab(tab)) leaveScannedView();

    if (!tab.bookId) {
        // A brand-new tab that hasn't started loading yet (shouldn't
        // normally be reachable via switch/close, since openNewTab's
        // caller loads immediately -- guarded defensively anyway).
        welcome.classList.remove('hidden');
        bookContent.classList.add('hidden');
        renderTabStrip();
        return;
    }

    // Sidebar state first: it doesn't depend on the reader, and starting
    // it now is what marks a restore "in flight" before the save at the
    // bottom of this function can read a half-built DOM.
    restoreActiveTabTreeState();

    if (isScannedTab(tab)) {
        // Reloads this tab's PDF at its last page/zoom, like the linked-PDF pane does on a switch.
        activateScannedTab(tab);
        renderTabStrip();
        saveTabsToServer();
        return;
    }

    if (!tab.slidesData.length) {
        applyTabPdfDom(tab);
        loadRestoredTabContent(tab, index);
        renderTabStrip();
        saveTabsToServer();
        return;
    }

    // ── Re-render this tab's slides from its cached data ──
    // renderToken is per-tab (tabs.js), so bumping it here is scoped to
    // THIS tab only -- it does not cancel any in-flight background load
    // happening for a different tab.
    renderToken++;
    var myToken = renderToken;
    welcome.classList.add('hidden');
    bookContent.classList.remove('hidden');
    // Silent slide jump target: makes the first chunk include the saved
    // anchor slide, so deep positions in large books land immediately
    // instead of waiting on progressive chunk rendering.
    var anchor = tab.scrollPos;
    var readerRestoreId = beginReaderRestore();
    renderAllSlides(myToken, anchor ? { type: 'slide', value: anchor.slideNumber, silent: true } : null);

    // ── Restore exact scroll position ──
    if (anchor) {
        restoreScrollOffset(anchor, myToken, undefined, function() { endReaderRestore(readerRestoreId); });
    } else {
        reader.scrollTop = 0;
        endReaderRestore(readerRestoreId);
    }

    // ── Restore PDF pane (per-tab: option 2, team decision) ──
    applyTabPdfDom(tab);
    if (tab.pdfPaneActive && tab.pdfLinked) {
        if (tab.pdfLastKnownPage) {
            PdfPane.load(tab.bookId, tab.pdfLastKnownPage).catch(function(err) {
                console.error('PDF restore failed on tab switch:', err);
            });
        } else if (tab.scrollPos) {
            syncPdfToSlide(tab.scrollPos.slideNumber, true);
        }
    }

    renderTabStrip(); // reflect the new active tab in the strip itself

    // Persist which tab is now active even if nothing else changes this
    // tick (e.g. switching to an already-loaded tab fires no scroll/load
    // event that would otherwise trigger saveSession's saveTabsToServer
    // call) -- so a reload right after switching tabs still reopens on
    // the tab the user was actually looking at, not the one before.
    saveTabsToServer();
}

// ── Book Content Loading ──
// jumpTarget (optional): { type: 'anchor'|'slide', value, words?, silent? }
// ── Book Content Loading ──
// jumpTarget (optional): { type: 'anchor'|'slide', value, words?, silent? }
// sourceRoot (optional): the tree pane (bookTree or catTree) this open
// was triggered from, when known. Sets the active tab's treeState.root
// accordingly -- ALWAYS overwrites the previous value when provided,
// even for an in-place navigation within an already-open tab: if the
// user opens a #book-tree book into a tab that previously showed a
// #cat-tree-originated one, that tab's "home pane" for tree-restore
// purposes genuinely changes to #book-tree from this point on. Omitted
// only by callers with no tree-click context at all (session restore,
// before its own pane is known -- see loadRestoredTabContent), in which
// case any existing treeState is left untouched rather than reset.
function loadBookContent(bookId, jumpTarget, sourceRoot) {
    // Pin the tab this load belongs to RIGHT NOW, synchronously, before
    // any fetch/await gives the user a chance to switch/open another tab
    // (Ctrl+click a heading -> openNewTab -> activeTabIndex moves on).
    // Everything below that runs asynchronously (the .then() callback)
    // must check/write THIS object directly rather than going back
    // through the currentBookId/currentSlidesData/renderToken shims,
    // which always resolve to whichever tab is active AT THAT LATER
    // MOMENT -- not necessarily this one anymore. Without this pin, a
    // load abandoned for a next Ctrl+click either silently drops its own
    // tab's content (leaving it permanently empty, so it has nothing to
    // save/restore later) or -- if the two tabs' renderTokens happen to
    // coincide -- gets mis-delivered into the NOW-active tab, corrupting
    // it and making the just-clicked heading's scroll target unfindable.
    // This is worst for the first tab of a session, since it's the tab
    // most often abandoned immediately for the very next click, before
    // any other tab exists yet to slow that next click down.
    var targetTab = getActiveTab();
    // A library book opened in place over a scanned document: the tab is a library tab again, and the scanned
    // reader hands the reader area back (releasing its PDF).
    if (isScannedTab(targetTab)) becomeLibraryTab(targetTab);
    leaveScannedView();
    currentBookId = bookId;
    // Every open funnels through here, so this is the one place the
    // "recently read" ordering needs to be fed from -- and also the one
    // place the ACTIVE tab's title needs to be kept in sync, so
    // navigating to a different book within an already-open tab (rather
    // than opening a new one) doesn't leave that tab's label showing the
    // stale, previously-open book's title. openBook's newTab branch
    // already sets the title on the FRESH tab before this runs (see its
    // own comment), so this can unconditionally overwrite it here too --
    // for a brand-new tab it's just redundantly setting the same value
    // that was already correct.
    var navigatedBook = books.find(function(b) { return String(b.id) === String(bookId); });
    if (navigatedBook) {
        getActiveTab().title = navigatedBook.title;
        renderTabStrip();
    }
    // treeState.root: see this function's own doc comment for when this
    // does and doesn't overwrite. A fresh {root, snapshot: null} object
    // is created here (rather than just setting .root on a possibly-null
    // treeState) so restoreActiveTabTreeState has a root to read even
    // before the first real captureActiveTabTreeState snapshot exists
    // (e.g. switching away from this tab before any scroll/switch event
    // has fired a capture yet).
    if (sourceRoot) {
        getTabTreeState(getActiveTab()).root = (sourceRoot === catTree) ? 'cat' : 'main';
    }
    recordBookRead(bookId);
    welcome.classList.add('hidden');
    bookContent.classList.remove('hidden');
    bookContent.innerHTML = '<div class="loading-msg">جارٍ تحميل الكتاب...</div>';

    // Refresh this book's PDF-link status regardless of which pane
    // triggered the load (main tree or categories curtain both funnel
    // through here -- see the comment a few lines below about clearing
    // heading state from either pane). Drives whether #btn-pdf-toggle is
    // clickable and, if the pane is already open, reloads it for the new
    // book -- or closes it if the new book has no link, since staying
    // open showing the PREVIOUS book's PDF would be actively misleading.
    refreshPdfLinkStatus(bookId);

    // The reader always shows the active tab's book, and the tree always
    // re-syncs to match whichever tab is active (team decision -- tree
    // highlight/scroll is not per-tab). So opening a book into the
    // now-active tab still makes any currently-highlighted heading in
    // EITHER pane stale — clear both trackers, not just whichever pane
    // triggered this load. (loadBookContent is only ever called for the
    // tab that is, at this point, already the active one -- see
    // openBook's newTab branch, which calls openNewTab THEN
    // loadBookContent, and switchActiveTabDOM, which flips
    // activeTabIndex before doing any of its own DOM work.)
    mainActiveHeading.clear();
    catActiveHeading.clear();

    targetTab.renderToken++;
    var myToken = targetTab.renderToken;

    fetch('/api/books/' + bookId + '/content')
        .then(function(res) { return res.json(); })
        .then(function(slides) {
            // Compare against THIS tab's own token, not whichever tab the
            // renderToken shim currently resolves to -- see this
            // function's top-of-body comment. A further load of a
            // DIFFERENT book into this SAME tab (e.g. clicking another
            // book before this fetch returned) still correctly bumps
            // targetTab.renderToken again and supersedes this one.
            if (myToken !== targetTab.renderToken) return; // a newer load for THIS tab started meanwhile
            targetTab.slidesData = slides || [];

            if (targetTab !== getActiveTab()) {
                // The user switched to/opened a different tab before this
                // tab's own content arrived. Its data is now cached on
                // the tab object -- correct, but DO NOT touch the shared
                // #reader DOM, which belongs to whichever tab is actually
                // on screen right now. switchActiveTabDOM will render
                // this from cache instantly, no refetch, whenever the
                // user comes back to this tab.
                //
                // scrollPos, however, CANNOT be left for switchActiveTabDOM
                // to sort out later the way slidesData can: that function's
                // cache-hit branch only ever REPLAYS an existing
                // tab.scrollPos (var anchor = tab.scrollPos) -- it has no
                // way to derive one from jumpTarget, which is a local
                // argument to THIS function and was never stored anywhere
                // on the tab. Previously this branch simply returned here,
                // silently dropping jumpTarget -- so an abandoned tab's
                // scrollPos stayed null forever (nothing else ever writes
                // it once the tab stops being active), and switchActiveTabDOM
                // would later render from cache but scroll to the top
                // (reader.scrollTop = 0), with that null persisted on the
                // very next save. This is the confirmed root cause of the
                // oldest-tab/single-reader restore failure: whichever tab
                // is abandoned before its own fetch resolves -- overwhelmingly
                // tab 1, opened before any other tab existed to slow the
                // next click down, or the sole tab in a single-reader
                // session restarted before its own navigation settled --
                // ends up with this same permanently-null scrollPos, while
                // its TOC highlight (captured separately, independently,
                // by captureActiveTabTreeState) is unaffected and correct.
                //
                // Fixed by deriving scrollPos from jumpTarget directly, with
                // no DOM access at all -- the target slide is already fully
                // known from the click that produced jumpTarget (h.slide_number
                // for a 'slide' target, or slideHint for an 'anchor' one --
                // see the two call sites that attach it precisely so this
                // path has a usable slide number even without ever touching
                // the DOM). A plain open with no jumpTarget lands at slide 1
                // by construction, same as a fresh top-of-book load.
                if (!targetTab.scrollPos) {
                    var derivedSlide = null;
                    if (jumpTarget) {
                        derivedSlide = (jumpTarget.type === 'slide') ? jumpTarget.value : jumpTarget.slideHint;
                    } else {
                        derivedSlide = 1;
                    }
                    if (derivedSlide != null) {
                        targetTab.scrollPos = { slideNumber: derivedSlide, offset: 0 };
                    }
                }
                saveTabsToServer();
                return;
            }

            renderAllSlides(myToken, jumpTarget, targetTab);
            // Only needed when renderAllSlides had no jump target to
            // scroll to (e.g. a book opened fresh from the tree, landing
            // at the top) -- when there IS one, scrollToAnchorWhenReady/
            // scrollToSlideWhenReady already own the post-navigation save
            // (see their own comment), guarded against the same content-
            // not-settled-yet window this unconditional call doesn't know
            // about.
            //
            // Pinned to targetTab (captured synchronously at the top of
            // this function, before any later navigation could move
            // activeTabIndex) rather than a bare saveSession(), which
            // resolves getActiveTab() only once the 150ms timer actually
            // fires -- the same "wrong tab by the time the deferred save
            // runs" hazard scrollToAnchorWhenReady/scrollToSlideWhenReady
            // had (see their own comment), just here on a plain book-title
            // Ctrl+click (no heading -> no jumpTarget) instead of a
            // heading click. A book landing at the top of its content
            // has offset 0 at slide 1 by construction -- no DOM
            // measurement needed, same reasoning as the jump-target case.
            if (!jumpTarget || jumpTarget.silent) {
                setTimeout(function() {
                    if (targetTab.bookId == null) return;
                    // Prefer a live read if this tab is still the one on
                    // screen (covers the case where the user scrolled
                    // during this 150ms, or jumpTarget.silent restored to
                    // a real mid-book position rather than the top) --
                    // fall back to the known top-of-book default only
                    // when the tab has since gone off-screen (switched
                    // away) and nothing better is available.
                    if (targetTab === getActiveTab() && !isReaderRestorePending()) {
                        var anchor = getCurrentTopSlideInfo();
                        if (anchor) targetTab.scrollPos = { slideNumber: anchor.slideNumber, offset: anchor.offset };
                    } else if (!targetTab.scrollPos) {
                        targetTab.scrollPos = { slideNumber: 1, offset: 0 };
                    }
                    persistNavigatedTab(targetTab);
                }, 150);
            }
        })
        .catch(function(err) {
            console.error('Error loading book:', err);
            if (targetTab === getActiveTab()) {
                bookContent.innerHTML = '<div class="error-msg">تعذر تحميل الكتاب</div>';
            }
        });
}

// Renders the first batch of slides immediately (instant first paint even
// for very large books), then appends the rest in small batches via
// setTimeout so the browser stays responsive instead of freezing on one
// giant DOM insertion.
function renderAllSlides(token, jumpTarget, targetTab) {
    if (targetTab === undefined) targetTab = getActiveTab();
    var slides = targetTab.slidesData;
    if (!slides.length) {
        bookContent.innerHTML = '<div class="empty-msg">لا يوجد محتوى في هذا الكتاب</div>';
        return;
    }

    var firstChunkSize = CHUNK_SIZE;
    if (jumpTarget && jumpTarget.type === 'slide') {
        firstChunkSize = Math.max(firstChunkSize, jumpTarget.value + 3);
    } else if (jumpTarget && jumpTarget.type === 'anchor' && jumpTarget.slideHint != null) {
        // An anchor's DOM element can sit well past the default first
        // chunk in a large book -- widen it the same way a slide-type
        // jump does, using the heading's own known slide number
        // (slideHint) rather than leaving scrollToAnchorWhenReady to find
        // it only via its retry-polling loop racing appendRemainingChunks.
        firstChunkSize = Math.max(firstChunkSize, jumpTarget.slideHint + 3);
    }

    // fullLoad (set only by openBook's newTab branch): draw every slide in
    // one write so the jump target is certain to exist before the scroll
    // starts. Crosswalk lookups still go out per CHUNK_SIZE batch so no
    // single request carries the whole book's ids.
    var fullLoad = !!(jumpTarget && jumpTarget.fullLoad && !jumpTarget.silent);
    if (fullLoad) firstChunkSize = slides.length;

    var firstChunk = slides.slice(0, firstChunkSize);
    bookContent.innerHTML = firstChunk.map(buildSlideHtml).join('');
    if (fullLoad) {
        for (var xi = 0; xi < firstChunk.length; xi += CHUNK_SIZE) {
            applyXrefToChunk(firstChunk.slice(xi, xi + CHUNK_SIZE), token, targetTab);
        }
    } else {
        applyXrefToChunk(firstChunk, token, targetTab);
    }

    if (jumpTarget && !jumpTarget.silent) {
        // New-tab (fullLoad) jumps only: instant scroll instead of the
        // smooth animation.
        var ntOpts = fullLoad ? { instant: true } : undefined;
        if (jumpTarget.type === 'anchor') {
            scrollToAnchorWhenReady(jumpTarget.value, undefined, jumpTarget.words, undefined, targetTab, ntOpts);
        } else if (jumpTarget.type === 'slide') {
            scrollToSlideWhenReady(jumpTarget.value, undefined, jumpTarget.words, undefined, targetTab, ntOpts);
        }
    }

    if (slides.length > firstChunkSize) {
        appendRemainingChunks(slides, firstChunkSize, token, targetTab);
    }
}

function appendRemainingChunks(slides, startIndex, token, targetTab) {
    if (targetTab === undefined) targetTab = getActiveTab();
    if (token !== targetTab.renderToken) return; // cancelled — this tab switched books or toggled tashkeel again
    if (targetTab !== getActiveTab()) return; // this tab is no longer on screen -- stop growing DOM nobody sees
    var end = Math.min(startIndex + CHUNK_SIZE, slides.length);
    var chunk = slides.slice(startIndex, end);
    var html = chunk.map(buildSlideHtml).join('');
    bookContent.insertAdjacentHTML('beforeend', html);
    applyXrefToChunk(chunk, token, targetTab);
    if (end < slides.length) {
        setTimeout(function() { appendRemainingChunks(slides, end, token, targetTab); }, 0);
    }
}

// scrollToAnchorWhenReady / scrollToSlideWhenReady both animate the
// reader (scrollIntoView({behavior:'smooth'})) toward the just-navigated-
// to target, then save 300ms later once the animation has settled. That
// 300ms -- and, before it, the retry-polling window while the fetched
// content isn't in the DOM yet -- is a live gap during which
// getCurrentTopSlideInfo() reads a transient position: the previous
// book/page (nothing has rendered yet) or a slide mid-flight between the
// old and new position (animation still running). captureActiveTabScroll
// and saveSession are guarded against reading during a RESTORE
// (isReaderRestorePending), but nothing previously guarded them against
// reading during this outbound-navigation window -- so a pagehide/
// visibilitychange-triggered flushTabsSave (app or tab closed right after
// clicking a TOC heading, before the animation/fetch finished) could
// capture and persist that transient position instead of the real target,
// which is exactly the "reopens on the wrong page" symptom: the click was
// registered (heading highlighted, tree scrolled to it -- state.main is
// unaffected by this), but tab.scrollPos got overwritten with garbage
// before the real saveSession ever got to run.
//
// Fixed by marking this same in-flight window with the existing
// beginReaderRestore/endReaderRestore pair used for restores -- it's the
// same class of hazard (reader content not yet settled at its real
// position), so it gets the same guard. captureActiveTabScroll/saveSession
// already no-op while isReaderRestorePending() is true; this just makes
// them see this window as pending too, so a capture taken during it (by
// flushTabsSave or the debounced scroll listener) is skipped instead of
// clobbering the last good scrollPos.
//
// SEPARATE, second hazard fixed here too: the deferred save at the end of
// this function used to just call saveSession(), which writes the anchor
// to getActiveTab() -- whichever tab is active at the moment the 300ms
// timer actually fires, NOT necessarily the tab that was navigated when
// the timer was started. Opening a book into a tab and immediately
// Ctrl-clicking a heading to open a SECOND tab (before the first tab's
// own 300ms settle timer has fired) moves activeTabIndex on right away;
// when that first timer then fires, saveSession's getActiveTab() resolves
// to the *new* (second) tab, not the one that was actually scrolled --
// silently writing tab 1's anchor into tab 2's scrollPos and leaving tab
// 1's own scrollPos exactly as makeEmptyTab() created it: null, forever
// (nothing else ever touches a tab once the user has moved on from it).
// That reproduces precisely: TOC heading highlighted correctly (tree
// state is captured fresh, per-tab, by captureActiveTabTreeState/
// captureActiveTabState right when the user leaves), but the reader
// lands on the wrong/top page for that tab specifically -- worse for the
// FIRST tab opened in a session, since it's the one most likely to be
// left immediately for a next click, before any other tab existed to
// supply the "some time passed before switching" gap that protects
// later tabs. Fixed by pinning the actual tab being navigated (read
// once, synchronously, via getActiveTab() at call time -- before any
// later navigation can move activeTabIndex) and writing scrollPos
// directly onto THAT tab object instead of going through saveSession's
// always-current getActiveTab(), then persisting explicitly.
function scrollToAnchorWhenReady(anchorId, attemptsLeft, words, restoreId, targetTab, nt) {
    attemptsLeft = attemptsLeft === undefined ? 40 : attemptsLeft;
    if (restoreId === undefined) restoreId = beginReaderRestore();
    if (targetTab === undefined) targetTab = getActiveTab();
    var el = document.getElementById(anchorId);
    if (el) {
        el.scrollIntoView({ behavior: (nt && nt.instant) ? 'instant' : 'smooth', block: 'start' });
        var slideEl = el.closest ? el.closest('.slide-page') : null;
        if (words && words.length && slideEl) {
            highlightInSlide(slideEl, words);
        } else {
            clearHighlights();
        }
        // The target position is already fully known right here -- this
        // element's own containing slide, offset 0 (an anchor jump always
        // lands at the top of its slide) -- so it's captured onto
        // targetTab NOW, synchronously, rather than by re-measuring the
        // live DOM 300ms from now (see saveNavigatedTabScroll's own
        // comment for why that later re-measurement is unsafe once a tab
        // switch has happened in between). The 300ms delay still matters
        // for WHEN to persist it (after the scroll animation settles, so
        // a rapid pagehide/flush during the animation doesn't race an
        // earlier, still-in-flight save) -- just not for measuring it.
        var slideNumForAnchor = slideEl ? parseInt(slideEl.dataset.slideNumber, 10) : null;
        if (targetTab.bookId != null && slideNumForAnchor != null) {
            targetTab.scrollPos = { slideNumber: slideNumForAnchor, offset: 0 };
        }
        setTimeout(function() { endReaderRestore(restoreId); persistNavigatedTab(targetTab); }, 300);
        return;
    }
    if (attemptsLeft <= 0) { endReaderRestore(restoreId); return; }
    setTimeout(function() { scrollToAnchorWhenReady(anchorId, attemptsLeft - 1, words, restoreId, targetTab, nt); }, 50);
}

function scrollToSlideWhenReady(slideNumber, attemptsLeft, words, restoreId, targetTab, nt) {
    attemptsLeft = attemptsLeft === undefined ? 40 : attemptsLeft;
    if (restoreId === undefined) restoreId = beginReaderRestore();
    if (targetTab === undefined) targetTab = getActiveTab();
    var el = bookContent.querySelector('[data-slide-number="' + slideNumber + '"]');
    if (el) {
        el.scrollIntoView({ behavior: (nt && nt.instant) ? 'instant' : 'smooth', block: 'start' });
        if (words && words.length) {
            highlightInSlide(el, words);
        } else {
            clearHighlights();
        }
        // Same reasoning as scrollToAnchorWhenReady above: the target
        // slide is already known (it's the argument this function was
        // called with) -- capture it onto targetTab synchronously rather
        // than re-measuring later.
        if (targetTab.bookId != null) {
            targetTab.scrollPos = { slideNumber: slideNumber, offset: 0 };
        }
        setTimeout(function() { endReaderRestore(restoreId); persistNavigatedTab(targetTab); }, 300);
        return;
    }
    if (attemptsLeft <= 0) { endReaderRestore(restoreId); return; }
    setTimeout(function() { scrollToSlideWhenReady(slideNumber, attemptsLeft - 1, words, restoreId, targetTab, nt); }, 50);
}

// Persists a tab's already-updated scrollPos (set synchronously by
// scrollToAnchorWhenReady/scrollToSlideWhenReady the instant the target
// was found) to the server, once the reader has genuinely settled
// (isReaderRestorePending false). No DOM re-measurement here -- the
// value is already correct on targetTab; this only decides WHEN it's
// safe to fire the network save, same debounce-safety saveSession always
// applied, without saveSession's getActiveTab() ambiguity.
function persistNavigatedTab(targetTab) {
    if (!targetTab || !targetTab.bookId) return;
    if (isReaderRestorePending()) return;
    saveTabsToServer();
}

// ── Search-term highlighting ──
// Mirrors the diacritic/letter-variant-tolerant matching used server-side
// for snippet generation (see build_highlight_regex in app.py), so a word
// highlighted in a result snippet is found and highlighted the same way on
// the actual page after navigating to it.
var ALEF_CLASS = '[اأإآ]';
var YAA_CLASS = '[يى]';
var TASHKEEL_CLASS_SRC = '[\\u064B-\\u065F\\u0670\\u0640]*';

function escapeRegexChar(ch) {
    return ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function charClassForHighlight(ch) {
    if (ch === 'ا') return ALEF_CLASS;
    if (ch === 'ي') return YAA_CLASS;
    var dc = window.AD && AD.digitClass(ch);   // any digit form matches all digit forms
    if (dc) return dc;
    return escapeRegexChar(ch);
}

function buildHighlightRegex(words) {
    if (!words || !words.length) return null;
    var patterns = [];
    for (var i = 0; i < words.length; i++) {
        var w = words[i];
        if (!w) continue;
        var chars = [];
        for (var j = 0; j < w.length; j++) chars.push(charClassForHighlight(w[j]));
        if (chars.length) patterns.push(chars.join(TASHKEEL_CLASS_SRC));
    }
    if (!patterns.length) return null;
    try {
        return new RegExp('(?:' + patterns.join('|') + ')', 'g');
    } catch (e) {
        return null;
    }
}

function clearHighlights() {
    var marks = bookContent.querySelectorAll('mark.search-hit');
    marks.forEach(function(m) {
        var parent = m.parentNode;
        if (!parent) return;
        parent.replaceChild(document.createTextNode(m.textContent), m);
        parent.normalize();
    });
}

function highlightInSlide(slideEl, words) {
    clearHighlights();
    var regex = buildHighlightRegex(words);
    if (!regex) return;

    var walker = document.createTreeWalker(slideEl, NodeFilter.SHOW_TEXT, null, false);
    var textNodes = [];
    var node;
    while ((node = walker.nextNode())) {
        regex.lastIndex = 0;
        if (node.nodeValue && regex.test(node.nodeValue)) textNodes.push(node);
    }

    var firstMark = null;
    textNodes.forEach(function(textNode) {
        var text = textNode.nodeValue;
        regex.lastIndex = 0;
        var lastIndex = 0;
        var frag = document.createDocumentFragment();
        var m, found = false;
        while ((m = regex.exec(text))) {
            found = true;
            if (m.index > lastIndex) frag.appendChild(document.createTextNode(text.slice(lastIndex, m.index)));
            var markEl = document.createElement('mark');
            markEl.className = 'search-hit';
            markEl.textContent = m[0];
            frag.appendChild(markEl);
            if (!firstMark) firstMark = markEl;
            lastIndex = m.index + m[0].length;
            if (m[0].length === 0) regex.lastIndex++;
        }
        if (!found) return;
        if (lastIndex < text.length) frag.appendChild(document.createTextNode(text.slice(lastIndex)));
        textNode.parentNode.replaceChild(frag, textNode);
    });

    if (firstMark) {
        setTimeout(function() {
            firstMark.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }, 60);
    }
}

// ── Draggable sidebar splitter ──
var UI_STATE_SIDEBAR_WIDTH_KEY = 'sidebar_width';
var UI_STATE_SIDEBAR_COLLAPSED_KEY = 'sidebar_collapsed';

// Fully collapses #sidebar to a slim rail (width: 0, via the .collapsed
// class -- see style.css) rather than narrowing it, freeing width for
// text+PDF split view without permanently losing the TOC -- one click on
// #btn-sidebar-collapse (which lives OUTSIDE #sidebar so it stays
// reachable while collapsed -- see index.html) restores it. Independent
// of, but composes with, the PDF-toggle's own auto-shrink-to-220px
// behavior in setupPdfToggle(): collapsing always wins visually (0 width
// beats any shrunk width), and restoring here re-applies whatever the
// splitter's own last dragged width was, not the PDF-toggle's temporary
// 220px.
function setupSidebarCollapse() {
    var btn = document.getElementById('btn-sidebar-collapse');
    if (!btn || !sidebar) return;

    // Positioned directly from #btn-cat-toggle's own REAL, live bounding
    // box -- the فهرس الكتب label this used to be measured from has been
    // removed from .sidebar-header (see index.html), so there's no
    // reason to keep going through it as a stand-in reference; anchoring
    // straight to #btn-cat-toggle is both simpler and a more literal
    // match for the actual goal (perfect alignment with the categories
    // toggle). Earlier versions guessed a static top/right, and another
    // mixed up coordinate systems: getBoundingClientRect() is always
    // VIEWPORT-relative, but this button's own top/right (position:
    // absolute) resolve against its containing block, #main-layout --
    // which itself starts 56px below the viewport top (#main-layout's
    // margin-top). Using a raw viewport-relative rect value as-is
    // silently added that 56px twice, pushing the button well past where
    // it visually belongs. Every measurement below is converted into
    // #main-layout-relative coordinates by subtracting parentRect's own
    // top/right first.
    function alignWithCatToggle() {
        if (!catToggleIcon || sidebar.classList.contains('collapsed')) return;   // a folded sidebar has no real measurements
        var catRect = catToggleIcon.getBoundingClientRect();
        var parentRect = btn.offsetParent
            ? btn.offsetParent.getBoundingClientRect()
            : { top: 0, right: window.innerWidth };
        // Same ROW as #btn-cat-toggle (same top), sitting just to its
        // left, rather than stacked underneath it. Now that
        // .sidebar-header is only as tall as one button (no more label,
        // no more reserved clearance padding), there's no headroom left
        // below #btn-cat-toggle to stack a second button without
        // overshooting the header into the search box / separator below
        // it -- and mirroring #btn-cat-toggle's own right offset would
        // put this button at that SAME x position too, fully overlapping
        // it if top also matched. Side-by-side avoids both problems at
        // once, costs no extra header height, and still reads as
        // "aligned with the categories toggle."
        btn.style.top = (catRect.top - parentRect.top) + 'px';
        // Order from the right: fold/unfold button first, then the categories button (pushed left by
        // .sidebar-header's start padding), then the scanned-books button.
        var sameGap = parseFloat(getComputedStyle(catToggleIcon).marginBottom) || 6;
        var catRight = parentRect.right - catRect.right;
        btn.style.right = (catRight - btn.offsetWidth - sameGap) + 'px';
        if (ocrToggleIcon) {
            ocrToggleIcon.style.top = btn.style.top;
            ocrToggleIcon.style.right = (catRight + catRect.width + sameGap) + 'px';
        }
    }
    alignWithCatToggle();
    // Re-align on resize: rect.top/right are viewport-relative, and
    // #sidebar-header's own layout doesn't reflow on width changes, but
    // this keeps the two buttons correct if that ever changes.
    window.addEventListener('resize', alignWithCatToggle);

    var collapsed = uiStateGet(UI_STATE_SIDEBAR_COLLAPSED_KEY, false) === true;
    sidebar.classList.toggle('collapsed', collapsed);
    btn.classList.toggle('open', collapsed);
    document.body.classList.toggle('sidebar-collapsed', collapsed);
    if (layoutSplitter) layoutSplitter.classList.toggle('hidden', collapsed);

    btn.addEventListener('click', function() {
        collapsed = !collapsed;
        sidebar.classList.toggle('collapsed', collapsed);
        document.body.classList.toggle('sidebar-collapsed', collapsed);
        btn.classList.toggle('open', collapsed);
        if (layoutSplitter) layoutSplitter.classList.toggle('hidden', collapsed);
        uiStateSet(UI_STATE_SIDEBAR_COLLAPSED_KEY, collapsed);
    });
}

function setupSplitter() {
    if (!layoutSplitter || !sidebar) return;

    var saved = uiStateGet(UI_STATE_SIDEBAR_WIDTH_KEY, null);
    if (saved) sidebar.style.width = saved;

    var dragging = false, startX = 0, startWidth = 0;

    layoutSplitter.addEventListener('pointerdown', function(e) {
        dragging = true;
        startX = e.clientX;
        startWidth = sidebar.getBoundingClientRect().width;
        layoutSplitter.classList.add('dragging');
        document.body.style.userSelect = 'none';
        if (layoutSplitter.setPointerCapture) {
            try { layoutSplitter.setPointerCapture(e.pointerId); } catch (e2) {}
        }
    });

    layoutSplitter.addEventListener('pointermove', function(e) {
        if (!dragging) return;
        // The sidebar is docked at the right edge of the layout; moving the
        // pointer toward the reader (left) should widen it.
        var delta = startX - e.clientX;
        var newWidth = Math.max(260, Math.min(600, startWidth + delta));
        sidebar.style.width = newWidth + 'px';
    });

    function endDrag() {
        if (!dragging) return;
        dragging = false;
        layoutSplitter.classList.remove('dragging');
        document.body.style.userSelect = '';
        uiStateSet(UI_STATE_SIDEBAR_WIDTH_KEY, sidebar.style.width);
    }
    layoutSplitter.addEventListener('pointerup', endDrag);
    layoutSplitter.addEventListener('pointercancel', endDrag);
}

// Draggable divider between #pdf-pane and #reader -- same pointer-events
// drag mechanics as setupSplitter() above, applied to #pdf-pane's width
// instead of #sidebar's. Restores the user's last-dragged width on the
// next split-view session, same persistence pattern (uiStateGet/Set).
function setupPdfSplitter() {
    var pdfSplitter = document.getElementById('pdf-layout-splitter');
    var pdfPane = document.getElementById('pdf-pane');
    if (!pdfSplitter || !pdfPane) return;

    var saved = uiStateGet(UI_STATE_PDF_PANE_WIDTH_KEY, null);
    if (saved) pdfPane.style.width = saved;

    var dragging = false, startX = 0, startWidth = 0;

    pdfSplitter.addEventListener('pointerdown', function(e) {
        dragging = true;
        startX = e.clientX;
        startWidth = pdfPane.getBoundingClientRect().width;
        pdfSplitter.classList.add('dragging');
        document.body.style.userSelect = 'none';
        if (pdfSplitter.setPointerCapture) {
            try { pdfSplitter.setPointerCapture(e.pointerId); } catch (e2) {}
        }
    });

    pdfSplitter.addEventListener('pointermove', function(e) {
        if (!dragging) return;
        // #pdf-pane sits to the left of #reader on screen; moving the
        // pointer toward the reader (right) should widen the PDF pane.
        var delta = e.clientX - startX;
        var maxWidth = document.getElementById('main-layout').clientWidth - 300;
        var newWidth = Math.max(280, Math.min(maxWidth, startWidth + delta));
        pdfPane.style.width = newWidth + 'px';
    });

    function endDrag() {
        if (!dragging) return;
        dragging = false;
        pdfSplitter.classList.remove('dragging');
        document.body.style.userSelect = '';
        uiStateSet(UI_STATE_PDF_PANE_WIDTH_KEY, pdfPane.style.width);
    }
    pdfSplitter.addEventListener('pointerup', endDrag);
    pdfSplitter.addEventListener('pointercancel', endDrag);
}

// Draggable divider between the scanned page image and its OCR text. Same idea as setupPdfSplitter();
// the width is remembered across sessions.
var UI_STATE_SCANNED_TEXT_WIDTH_KEY = 'scanned_text_panel_width';
function setupScannedSplitter() {
    var splitter = document.getElementById('scanned-splitter');
    var panel = document.getElementById('scanned-text-panel');
    var body = document.getElementById('scanned-body');
    if (!splitter || !panel || !body) return;

    var saved = uiStateGet(UI_STATE_SCANNED_TEXT_WIDTH_KEY, null);
    if (saved) panel.style.width = saved;

    var dragging = false, startX = 0, startWidth = 0;
    splitter.addEventListener('pointerdown', function(e) {
        dragging = true;
        startX = e.clientX;
        startWidth = panel.getBoundingClientRect().width;
        splitter.classList.add('dragging');
        document.body.style.userSelect = 'none';
        if (splitter.setPointerCapture) {
            try { splitter.setPointerCapture(e.pointerId); } catch (e2) {}
        }
    });
    splitter.addEventListener('pointermove', function(e) {
        if (!dragging) return;
        // The text panel is left of the splitter: dragging right widens it.
        var maxWidth = Math.max(240, body.clientWidth - 300);
        var w = Math.max(200, Math.min(maxWidth, startWidth + (e.clientX - startX)));
        panel.style.width = w + 'px';
    });
    function endDrag() {
        if (!dragging) return;
        dragging = false;
        splitter.classList.remove('dragging');
        document.body.style.userSelect = '';
        uiStateSet(UI_STATE_SCANNED_TEXT_WIDTH_KEY, panel.style.width);
    }
    splitter.addEventListener('pointerup', endDrag);
    splitter.addEventListener('pointercancel', endDrag);
}

// ── Categories curtain (التصنيفات) ──
// Toggle + resize + open/width session restoration. NOT a modal — no
// backdrop, no display:flex centering. Resize-drag logic mirrors
// setupSplitter() above exactly (Pointer Events, setPointerCapture,
// clamped width, server-side persistence) but is a fully separate
// mechanism: dragging this handle never touches #sidebar's width, and
// dragging #layout-splitter never touches this curtain's width.
var UI_STATE_CAT_OPEN_KEY = 'cat_curtain_open';
var UI_STATE_CAT_WIDTH_KEY = 'cat_curtain_width';

function setupCatCurtain() {
    if (!catCurtain || !catToggleIcon || !catResizeHandle) return;

    // Restore last width, if any -- falls back to whatever #sidebar's
    // current width is (its own CSS default, or its own restored width
    // from setupSplitter() above, which already ran by this point) so a
    // first-ever open matches the sidebar's width per the original spec,
    // and subsequent opens remember the curtain's own independent width.
    var savedWidth = uiStateGet(UI_STATE_CAT_WIDTH_KEY, null);
    if (savedWidth) {
        catCurtain.style.width = savedWidth;
    } else if (sidebar) {
        catCurtain.style.width = sidebar.getBoundingClientRect().width + 'px';
    }

    catToggleIcon.addEventListener('click', function() {
        toggleCatCurtain();
    });

    var closeCatBtn = document.getElementById('close-cat');
    if (closeCatBtn) {
        closeCatBtn.addEventListener('click', function() {
            setCatCurtainOpen(false);
        });
    }

    // ── Drag-to-resize (left edge) ──
    var dragging = false, startX = 0, startWidth = 0;

    catResizeHandle.addEventListener('pointerdown', function(e) {
        dragging = true;
        startX = e.clientX;
        startWidth = catCurtain.getBoundingClientRect().width;
        catResizeHandle.classList.add('dragging');
        document.body.style.userSelect = 'none';
        if (catResizeHandle.setPointerCapture) {
            try { catResizeHandle.setPointerCapture(e.pointerId); } catch (e2) {}
        }
    });

    catResizeHandle.addEventListener('pointermove', function(e) {
        if (!dragging) return;
        // The curtain is docked at the right edge, overlaying leftward
        // over the reader — moving the pointer toward the reader (left)
        // should widen it, same convention as the sidebar splitter.
        var delta = startX - e.clientX;
        var newWidth = Math.max(260, Math.min(700, startWidth + delta));
        catCurtain.style.width = newWidth + 'px';
    });

    function endResizeDrag() {
        if (!dragging) return;
        dragging = false;
        catResizeHandle.classList.remove('dragging');
        document.body.style.userSelect = '';
        uiStateSet(UI_STATE_CAT_WIDTH_KEY, catCurtain.style.width);
    }
    catResizeHandle.addEventListener('pointerup', endResizeDrag);
    catResizeHandle.addEventListener('pointercancel', endResizeDrag);

    // ── Restore last open/closed state ──
    // With saved tabs, each tab owns its own curtain state and the active
    // one is applied by restoreActiveTabTreeState -- restoring the global
    // value here too would flash the curtain open for a tab that saved it
    // collapsed. The global value only governs a session with no tabs.
    var hasSavedTabs = (uiStateGet('reading_tabs', []) || []).length > 0;
    if (!hasSavedTabs) applyGlobalCurtainFallback();
}

function applyGlobalCurtainFallback() {
    if (uiStateGet(UI_STATE_CAT_OPEN_KEY, false) === true) setCatCurtainOpen(true);
}

function toggleCatCurtain() {
    setCatCurtainOpen(!catCurtain.classList.contains('open'));
}

function setCatCurtainOpen(open) {
    // Opening this curtain closes the OCR curtain (the mirror of this is in setOcrCurtainOpen).
    if (open && typeof isOcrCurtainOpen === 'function' && isOcrCurtainOpen()) setOcrCurtainOpen(false);
    catCurtain.classList.toggle('open', open);
    catToggleIcon.classList.toggle('open', open);
    uiStateSet(UI_STATE_CAT_OPEN_KEY, !!open);
    // The curtain is per-tab state: record it on the active tab (a tab
    // with no book yet -- the initial welcome screen -- only has the
    // global value above).
    var activeTab = getActiveTab();
    if (activeTab && activeTab.bookId) {
        getTabTreeState(activeTab).curtainOpen = !!open;
        scheduleTabsSave();
    }
    if (open && !catTreeLoaded) {
        loadCatTree();
    }
}

// Call this any time the underlying library data changes (library update,
// embedding completion, bulk TOC import, DB link) — the same events that
// already call loadBooks() to refresh #book-tree. Without this, #cat-tree
// only ever fetched once, the first time the curtain was opened in a
// session, and silently went stale after that: closing and reopening it
// later, or opening it for the first time after a change made while it
// was still hidden, both kept showing the old snapshot with no visible
// sign anything was wrong. This makes the curtain behave the same as
// #book-tree — reflecting a change without requiring a page reload —
// while still not doing wasted work fetching a panel nobody's looking at:
// if the curtain is open right now, refetch immediately; if it's closed,
// just mark it stale so the next open fetches fresh instead of reusing
// catTreeData.
function invalidateCatTree() {
    catTreeLoaded = false;
    if (catCurtain.classList.contains('open')) {
        loadCatTree();
    }
}

// ══════════════════════════════════════════════════════════════
//  OCR CURTAIN (المقالات والكتب الممسوحة) — BEGIN
// ══════════════════════════════════════════════════════════════
// Right-docked drawer modelled on the categories curtain above: own resizable
// width (ocr_curtain_width), close button, remembered open state
// (ocr_curtain_open -- global, NOT per-tab), and mutual exclusion with
// #cat-curtain (opening one closes the other).
//
// Content: two stacked sections with a separator and ONE shared filter box --
// المقالات (flat list) above الكتب (grouped by author; each book expands to
// its TOC, fetched lazily from /api/ocr/books/<id>/structure).
//
// Scanned documents live ONLY in `ocrDocs` below. They are never pushed into
// `books` (-> #book-tree) or `catTreeData` (-> #cat-tree), so neither tree can
// ever show them; /api/books and /api/categories/tree don't return them either.
//
// Opening a document: this panel doesn't render scanned pages itself. It fires
// a cancelable 'ocr:open' CustomEvent on document with
//   detail = { id, dbId, title, author, volume, kind, pdfPage, printedPage,
//              heading, pdfMissing }
// and the reader that handles scanned documents claims it with
// event.preventDefault(). If nobody claims it, the panel says so in its
// status line instead of silently doing nothing.
//
// Refresh: while the curtain is open (and the tab visible) it polls
// /api/ocr/library/version every OCR_POLL_MS and reloads when the token
// changes; it also checks on every open and when the tab becomes visible again.
// If that endpoint is missing (older ocr_search_bp.py) it falls back to
// refetching /api/ocr/library and comparing the rows.
var UI_STATE_OCR_OPEN_KEY = 'ocr_curtain_open';
var UI_STATE_OCR_WIDTH_KEY = 'ocr_curtain_width';
var UI_STATE_OCR_ZOOM_KEY = 'ocr_zoom';          // last zoom/fit chosen with the scanned toolbar buttons (global)
var scannedUserZoomUntil = 0;                    // set by those buttons so scannedOnZoomChange knows the change is a user choice
var OCR_POLL_MS = 10000;

var ocrDocs = [];            // [{id, db_id, title, author, volume, kind: 'book'|'article', page_count, pdf_missing}]
var ocrIdBase = null;
var ocrLoaded = false;
var ocrUnavailable = false;
var ocrLoadPromise = null;
var ocrSig = null;
var ocrSigSupported = true;
var ocrRowsKey = '';
var ocrPollTimer = null;
var ocrGen = 0;              // bumped whenever the structure cache is invalidated (drops in-flight stale results)
var ocrStructCache = {};     // ocr id -> {toc: [...]}
var ocrStructStale = {};     // previous cache, shown while a changed book's TOC is refetched (no flicker)
var ocrStructLast = {};      // ocr id -> most recently fetched structure, whatever the cache generation (the scanned reader's labels/TOC marks read it)
var ocrStructPending = {};   // ocr id -> in-flight promise
var ocrOpenGroups = {};      // group key (mode|name) -> true
var ocrGroupMode = (uiStateGet('ocr_group_mode', 'author') === 'category') ? 'category' : 'author';   // how الكتب are grouped
var ocrOpenBooks = {};       // ocr id -> true
var ocrFilterTerm = '';
var ocrStatusTimer = null;

function isOcrCurtainOpen() {
    return !!ocrCurtain && ocrCurtain.classList.contains('open');
}

function setupOcrCurtain() {
    if (!ocrCurtain || !ocrToggleIcon || !ocrResizeHandle) return;
    restoreOcrSectionCollapse();   // saved UI state is loaded by now

    var savedWidth = uiStateGet(UI_STATE_OCR_WIDTH_KEY, null);
    if (savedWidth) {
        ocrCurtain.style.width = savedWidth;
    } else if (sidebar) {
        var sw = sidebar.getBoundingClientRect().width;
        ocrCurtain.style.width = (sw >= 260 ? sw : 320) + 'px';   // a collapsed sidebar measures 0
    }

    ocrToggleIcon.addEventListener('click', function() { setOcrCurtainOpen(!isOcrCurtainOpen()); });
    var closeBtn = document.getElementById('close-ocr');
    if (closeBtn) closeBtn.addEventListener('click', function() { setOcrCurtainOpen(false); });

    // ── Drag-to-resize (left edge) -- same mechanics as the categories curtain ──
    var dragging = false, startX = 0, startWidth = 0;
    ocrResizeHandle.addEventListener('pointerdown', function(e) {
        dragging = true;
        startX = e.clientX;
        startWidth = ocrCurtain.getBoundingClientRect().width;
        ocrResizeHandle.classList.add('dragging');
        document.body.style.userSelect = 'none';
        if (ocrResizeHandle.setPointerCapture) {
            try { ocrResizeHandle.setPointerCapture(e.pointerId); } catch (e2) {}
        }
    });
    ocrResizeHandle.addEventListener('pointermove', function(e) {
        if (!dragging) return;
        var delta = startX - e.clientX;
        ocrCurtain.style.width = Math.max(260, Math.min(700, startWidth + delta)) + 'px';
    });
    function endResizeDrag() {
        if (!dragging) return;
        dragging = false;
        ocrResizeHandle.classList.remove('dragging');
        document.body.style.userSelect = '';
        uiStateSet(UI_STATE_OCR_WIDTH_KEY, ocrCurtain.style.width);
    }
    ocrResizeHandle.addEventListener('pointerup', endResizeDrag);
    ocrResizeHandle.addEventListener('pointercancel', endResizeDrag);

    // ── One filter box for both sections ──
    if (ocrSearchInput) {
        ocrSearchInput.addEventListener('input', debounce(function() {
            ocrFilterTerm = ocrSearchInput.value;
            if (ocrSearchClear) ocrSearchClear.classList.toggle('hidden', !ocrFilterTerm.trim());
            renderOcrPanel();
        }, 150));
    }
    if (ocrSearchClear) {
        ocrSearchClear.addEventListener('click', function() {
            ocrSearchInput.value = '';
            ocrFilterTerm = '';
            ocrSearchClear.classList.add('hidden');
            renderOcrPanel();
            ocrSearchInput.focus();
        });
    }

    // A tab left in the background doesn't poll; catch up as soon as it is shown again.
    document.addEventListener('visibilitychange', function() {
        if (!document.hidden && isOcrCurtainOpen()) ocrCheckForChanges();
    });

    // Restore the remembered open state -- unless the categories curtain is already open
    // (a saved tab can still re-open it later; that closes this one again, see setCatCurtainOpen).
    if (uiStateGet(UI_STATE_OCR_OPEN_KEY, false) === true && !catCurtain.classList.contains('open')) {
        setOcrCurtainOpen(true);
    }
}

function setOcrCurtainOpen(open) {
    open = !!open;
    var was = isOcrCurtainOpen();
    // Opening one curtain closes the other (the mirror of this is in setCatCurtainOpen).
    if (open && catCurtain.classList.contains('open')) setCatCurtainOpen(false);
    ocrCurtain.classList.toggle('open', open);
    ocrToggleIcon.classList.toggle('open', open);
    ocrToggleIcon.setAttribute('aria-pressed', open ? 'true' : 'false');
    if (open !== was) uiStateSet(UI_STATE_OCR_OPEN_KEY, open);
    if (open) {
        ocrStartPolling();
        if (!ocrLoaded) loadOcrLibrary(); else ocrCheckForChanges();
    } else {
        ocrStopPolling();
    }
}

function ocrStartPolling() {
    if (ocrPollTimer) return;
    ocrPollTimer = setInterval(function() {
        if (document.hidden) return;
        ocrCheckForChanges();
    }, OCR_POLL_MS);
}

function ocrStopPolling() {
    if (ocrPollTimer) { clearInterval(ocrPollTimer); ocrPollTimer = null; }
}

// ── Data ──
function ocrFetchSig() {
    if (!ocrSigSupported) return Promise.resolve(null);
    return fetch('/api/ocr/library/version')
        .then(function(res) {
            if (res.status === 404 || res.status === 405) { ocrSigSupported = false; return null; }
            if (!res.ok) return null;
            return res.json().then(function(d) { return (d && d.sig != null) ? String(d.sig) : null; });
        })
        .catch(function() { return null; });
}

// Reloads only when something changed (or on the first successful load).
function ocrCheckForChanges() {
    if (!ocrLoaded) return loadOcrLibrary(true);
    if (!ocrSigSupported) return loadOcrLibrary(true);     // fallback: refetch, apply only if the rows differ
    return ocrFetchSig().then(function(sig) {
        if (!ocrSigSupported) return loadOcrLibrary(true);
        if (sig !== null && sig !== ocrSig) return loadOcrLibrary(true);
    });
}

function loadOcrLibrary(silent) {
    if (ocrLoadPromise) return ocrLoadPromise;
    if (!silent && !ocrLoaded) renderOcrPanel();
    var p = ocrFetchSig()
        .then(function(sig) {
            return fetch('/api/ocr/library')
                .then(function(res) {
                    if (!res.ok) throw new Error('OCR library fetch failed: ' + res.status);
                    return res.json();
                })
                .then(function(data) { applyOcrLibrary(data, sig); });
        })
        .catch(function(err) {
            console.error(err);
            if (!ocrLoaded) { ocrUnavailable = true; renderOcrPanel(); }   // keep a stale list if we already had one
        })
        .then(function() { if (ocrLoadPromise === p) ocrLoadPromise = null; });
    ocrLoadPromise = p;
    return p;
}

function applyOcrLibrary(data, sig) {
    var rows = (data && Array.isArray(data.books)) ? data.books : [];
    var docs = [];
    rows.forEach(function(r) {
        if (!r || typeof r.id !== 'number') return;
        docs.push({
            id: r.id,
            db_id: r.db_id,
            title: String(r.title == null ? '' : r.title),
            author: r.author ? String(r.author).trim() : '',
            volume: r.volume ? String(r.volume) : '',
            category: r.category ? String(r.category).trim() : '',
            kind: r.kind === 'article' ? 'article' : 'book',   // pipeline kinds: 'book' | 'article' (the API's 'scanned' fallback = book)
            page_count: r.page_count || 0,
            pdf_missing: !!r.pdf_missing
        });
    });
    var key = JSON.stringify(docs.map(function(d) {
        return [d.id, d.title, d.author, d.category, d.volume, d.kind, d.page_count, d.pdf_missing];
    }));
    var firstLoad = !ocrLoaded;
    var changed = firstLoad || key !== ocrRowsKey || (sig !== null && sig !== ocrSig);

    ocrDocs = docs;
    ocrIdBase = (data && typeof data.id_base === 'number') ? data.id_base : ocrIdBase;
    ocrRowsKey = key;
    ocrSig = sig;
    ocrLoaded = true;
    ocrUnavailable = false;
    if (!changed) return;

    // Drop expansion state of documents that no longer exist; keep the rest across the refresh.
    var live = {};
    docs.forEach(function(d) { live[d.id] = true; });
    Object.keys(ocrOpenBooks).forEach(function(id) { if (!live[id]) delete ocrOpenBooks[id]; });
    // TOCs may have changed: invalidate, but keep the old ones on screen until the new ones arrive.
    ocrGen++;
    ocrStructStale = ocrStructCache;
    ocrStructCache = {};
    ocrStructPending = {};
    ocrMarkGoneTabs();
    scannedRefreshStructure();      // the open scanned document's page labels / TOC marks follow the change
    renderOcrPanel();
    // First arrival of the list: a scanned book may already be open (restored tab) whose expand step was skipped
    // because the list was not there yet. Do it now.
    if (firstLoad && ocrCurrent.id != null) ocrRevealDocument(ocrCurrent.id);
}

function ocrLoadStructure(doc) {
    if (ocrStructCache[doc.id]) return Promise.resolve(ocrStructCache[doc.id]);
    if (ocrStructPending[doc.id]) return ocrStructPending[doc.id];
    var gen = ocrGen;
    var p = fetch('/api/ocr/books/' + encodeURIComponent(doc.id) + '/structure')
        .then(function(res) {
            if (!res.ok) {
                var e = new Error('OCR structure fetch failed: ' + res.status);
                e.status = res.status;
                throw e;
            }
            return res.json();
        })
        .then(function(data) {
            data = data || {};
            // The whole payload is kept (the scanned reader needs the page map and counts), not just the TOC.
            var s = {
                toc: Array.isArray(data.toc) ? data.toc : [],
                pages: data.pages || null,                       // {columns, rows: [[pdf_page, printed_page|null, suspect], ...]}
                printed_to_pdf: data.printed_to_pdf || {},
                duplicate_printed: data.duplicate_printed || [],
                total_pages: data.total_pages || 0,
                pdf_missing: !!data.pdf_missing
            };
            ocrStructLast[doc.id] = s;
            if (gen === ocrGen) {
                ocrStructCache[doc.id] = s;
                delete ocrStructStale[doc.id];
            }
            return s;
        })
        .then(function(s) {
            if (gen === ocrGen) delete ocrStructPending[doc.id];
            return s;
        }, function(err) {
            if (gen === ocrGen) delete ocrStructPending[doc.id];
            throw err;
        });
    ocrStructPending[doc.id] = p;
    return p;
}

// ── Rendering ──
function ocrEl(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
}

function ocrDocLabel(d) {
    return d.volume ? d.title + ' (' + d.volume + ')' : d.title;
}

// One resolver for an id that may be a library book or a scanned document (reserved range).
// -> { source: 'library'|'ocr'|null, title: string|null, gone: bool }
// gone is true only when the owning list is loaded and the id is absent; with an unloaded list the answer is
// "unknown" (source null, gone false), so a slow/unavailable OCR list never makes a document look removed.
function resolveDocInfo(id) {
    id = parseInt(id, 10);
    if (isNaN(id)) return { source: null, title: null, gone: false };
    var i;
    if (Array.isArray(books)) {
        for (i = 0; i < books.length; i++) {
            if (books[i].id === id) return { source: 'library', title: books[i].title, gone: false };
        }
    }
    for (i = 0; i < ocrDocs.length; i++) {
        if (ocrDocs[i].id === id) return { source: 'ocr', title: ocrDocLabel(ocrDocs[i]), gone: false };
    }
    if (ocrIdBase == null) return { source: null, title: null, gone: false };
    if (id > ocrIdBase) return { source: 'ocr', title: null, gone: ocrLoaded && !ocrUnavailable };
    return { source: 'library', title: null, gone: Array.isArray(books) && books.length > 0 };
}

// The read log (book_read_log: id -> epoch ms) holds library and scanned ids side by side; this lists it
// newest first with titles resolved from both lists.
function getRecentReads(limit) {
    var log = uiStateGet(UI_STATE_READ_LOG_KEY, {}) || {};
    return Object.keys(log).filter(function(k) { return typeof log[k] === 'number'; })
        .sort(function(a, b) { return log[b] - log[a]; })
        .slice(0, limit || 20)
        .map(function(k) {
            var info = resolveDocInfo(k);
            return { id: parseInt(k, 10), t: log[k], source: info.source, title: info.title, gone: info.gone };
        });
}

function ocrTextMatches(text, term) {
    return arNormalize(text).indexOf(term) !== -1;
}

function ocrDocMatches(d, term) {
    return !term || ocrTextMatches(d.title + ' ' + d.author + ' ' + d.volume, term);
}

function ocrCachedToc(d) {
    var s = ocrStructCache[d.id] || ocrStructStale[d.id];
    return s ? s.toc : null;
}

function ocrShowStatus(msg) {
    if (!ocrStatus) return;
    ocrStatus.textContent = msg;
    ocrStatus.classList.remove('hidden');
    if (ocrStatusTimer) clearTimeout(ocrStatusTimer);
    ocrStatusTimer = setTimeout(function() { ocrStatus.classList.add('hidden'); }, 6000);
}

// srcEvent (optional): the click/keydown that triggered it -- Ctrl/Cmd opens a new tab, like everywhere else in the reader.
// target.query (optional): a search query to highlight on the scanned page (set by the search/Ask steps).
function ocrOpenDocument(d, target, srcEvent) {
    target = target || {};
    // Several TOC rows can start on the same PDF page; remember WHICH one was clicked (search/Ask/doc opens clear it).
    ocrPinnedToc = (target.seq != null && target.pdf_page != null) ? { id: d.id, seq: target.seq, page: target.pdf_page, until: Date.now() + 2500 } : null;
    var ev = new CustomEvent('ocr:open', {
        cancelable: true,
        detail: {
            id: d.id, dbId: d.db_id, title: d.title, author: d.author, volume: d.volume, kind: d.kind,
            pdfPage: target.pdf_page != null ? target.pdf_page : null,
            printedPage: target.printed_page != null ? target.printed_page : null,
            heading: target.text || null,
            pdfMissing: d.pdf_missing,
            query: target.query || null,
            newTab: !!(srcEvent && isNewTabClick(srcEvent))
        }
    });
    var unclaimed = document.dispatchEvent(ev);   // false when a handler called preventDefault()
    if (ocrPinnedToc && ocrCurrent.id === d.id && ocrCurrent.page != null) ocrPinnedToc.page = ocrCurrent.page;
    if (!unclaimed) updateOcrCurrentMarks();      // clicking another row on the page already shown fires no page change
    if (unclaimed) ocrShowStatus('لم يُربَط قارئ الوثائق الممسوحة بعد: ' + ocrDocLabel(d));
}

// Rows are focusable and respond to Enter/Space like the click.
function ocrMakeActivatable(el, handler) {
    el.tabIndex = 0;
    el.setAttribute('role', 'button');
    el.addEventListener('click', handler);
    el.addEventListener('keydown', function(e) {
        if (e.target !== el) return;
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handler(e); }
    });
}

function renderOcrPanel() {
    if (!ocrArticlesList || !ocrBooksTree || !ocrScroll) return;
    var scrollTop = ocrScroll.scrollTop;
    ocrArticlesList.textContent = '';
    ocrBooksTree.textContent = '';

    if (!ocrLoaded) {
        ocrArticlesCount.textContent = '';
        ocrBooksCount.textContent = '';
        ocrBooksTree.appendChild(ocrEl('div', 'ocr-msg', ocrUnavailable
            ? 'قاعدة بيانات المستندات الممسوحة غير متاحة'
            : 'جارٍ التحميل...'));
        return;
    }

    var term = arNormalize(ocrFilterTerm);
    var articles = [], bookDocs = [];
    ocrDocs.forEach(function(d) {
        if (d.kind === 'article') {
            if (ocrDocMatches(d, term)) articles.push(d);
            return;
        }
        // A book also matches through the TOC entries already loaded for it.
        var toc = term ? ocrCachedToc(d) : null;
        var viaToc = !!toc && toc.some(function(t) { return ocrTextMatches(t.text, term); });
        if (ocrDocMatches(d, term) || viaToc) bookDocs.push(d);
    });

    // المقالات: flat list
    articles.sort(function(a, b) { return arCompare(a.title, b.title); });
    ocrArticlesCount.textContent = '';
    if (!articles.length) {
        ocrArticlesList.appendChild(ocrEl('div', 'ocr-empty', term ? 'لا نتائج' : 'لا توجد مقالات'));
    } else {
        var frag = document.createDocumentFragment();
        articles.forEach(function(d) { frag.appendChild(buildOcrArticleRow(d)); });
        ocrArticlesList.appendChild(frag);
    }

    // الكتب: grouped by author or by category (toggle), groups alphabetical, ungrouped last
    ocrBooksCount.textContent = '';
    if (!bookDocs.length) {
        ocrBooksTree.appendChild(ocrEl('div', 'ocr-empty', term ? 'لا نتائج' : 'لا توجد كتب'));
    } else {
        var groups = {}, order = [];
        bookDocs.forEach(function(d) {
            var key = ocrGroupKeyOf(d);
            if (!groups[key]) { groups[key] = []; order.push(key); }
            groups[key].push(d);
        });
        order.sort(function(a, b) {
            if (!a) return 1;
            if (!b) return -1;
            return arCompare(a, b);
        });
        var bfrag = document.createDocumentFragment();
        order.forEach(function(key) {
            groups[key].sort(function(a, b) {
                // Titles carry the volume word ("... المجلد الثالث"), so comparing full titles put Vol 3 before Vol 2
                // (ث-ا-ل before ث-ا-ن). Compare the title WITHOUT that phrase first, then the volume NUMBER.
                var baseA = (a.title || '').replace(/\s+(المجلد|الجزء)\s.*$/, ''), baseB = (b.title || '').replace(/\s+(المجلد|الجزء)\s.*$/, '');
                var byBase = arCompare(baseA, baseB);
                if (byBase) return byBase;
                var va = parseInt(a.volume, 10), vb = parseInt(b.volume, 10);
                if (!isNaN(va) && !isNaN(vb) && va !== vb) return va - vb;
                if (isNaN(va) !== isNaN(vb)) return isNaN(va) ? 1 : -1;
                return arCompare(a.title, b.title) || (a.volume || '').localeCompare(b.volume || '', 'ar', { numeric: true });
            });
            bfrag.appendChild(buildOcrGroupNode(key, groups[key], term));
        });
        ocrBooksTree.appendChild(bfrag);
    }
    ocrScroll.classList.toggle('ocr-filtering', !!term);      // a filter shows its matches even in a collapsed section
    ocrScroll.scrollTop = scrollTop;
    updateOcrCurrentMarks();
}

// الكتب grouping: by author or by category (the toggle in the section title). Open/closed state is kept per mode.
function ocrGroupKeyOf(d) { return ocrGroupMode === 'category' ? (d.category || '') : (d.author || ''); }
function ocrOpenKey(key) { return ocrGroupMode + '|' + key; }
function setOcrGroupMode(mode) {
    ocrGroupMode = (mode === 'category') ? 'category' : 'author';
    uiStateSet('ocr_group_mode', ocrGroupMode);
    updateOcrGroupToggle();
    renderOcrPanel();
}
function updateOcrGroupToggle() {
    var btns = document.querySelectorAll('#ocr-group-toggle button');
    for (var i = 0; i < btns.length; i++) btns[i].classList.toggle('active', btns[i].dataset.mode === ocrGroupMode);
}
(function() {
    var box = document.getElementById('ocr-group-toggle');
    if (!box) return;
    box.addEventListener('click', function(e) {
        var b = e.target.closest ? e.target.closest('button') : null;
        if (b && b.dataset.mode) setOcrGroupMode(b.dataset.mode);
    });
    updateOcrGroupToggle();
})();

// Applies the saved open/closed state of المقالات / الكتب. Called from setupOcrCurtain, i.e. after the saved UI
// state has loaded (reading it while this file is still being parsed would always give the default).
function restoreOcrSectionCollapse() {
    Object.keys(ocrCollapseKeys).forEach(function(id) {
        var sec = document.getElementById(id);
        if (sec) sec.classList.toggle('ocr-collapsed', uiStateGet(ocrCollapseKeys[id], false) === true);
    });
}

// المقالات / الكتب: a click on a section title (not on the buttons inside it) collapses / expands its list.
// The choice is remembered per section; while a filter is active the matches show regardless.
var ocrCollapseKeys = { 'ocr-articles-section': 'ocr_articles_collapsed', 'ocr-books-section': 'ocr_books_collapsed' };
(function() {
    Object.keys(ocrCollapseKeys).forEach(function(id) {
        var sec = document.getElementById(id);
        var title = sec ? sec.querySelector('.ocr-section-title') : null;
        if (!title) return;
        title.addEventListener('click', function(e) {
            if (e.target.closest && e.target.closest('.ocr-group-toggle')) return;
            var collapsed = !sec.classList.contains('ocr-collapsed');
            sec.classList.toggle('ocr-collapsed', collapsed);
            uiStateSet(ocrCollapseKeys[id], collapsed);
        });
    });
})();

function buildOcrArticleRow(d) {
    var row = ocrEl('div', 'ocr-article' + (d.pdf_missing ? ' ocr-missing' : ''));
    row.dataset.ocrId = d.id;
    var title = ocrEl('span', 'ocr-article-title', ocrDocLabel(d));
    title.title = d.title;
    row.appendChild(title);
    if (d.author) row.appendChild(ocrEl('span', 'ocr-article-author', d.author));
    if (d.pdf_missing) row.title = 'ملف PDF غير موجود في المسار المحفوظ';
    ocrMakeActivatable(row, function(e) { ocrOpenDocument(d, null, e); });
    return row;
}

function buildOcrGroupNode(authorKey, docs, term) {
    var wrap = ocrEl('div', 'cat-group');
    var header = ocrEl('div', 'cat-group-header');
    var arrow = ocrEl('span', 'cat-group-arrow');
    header.appendChild(arrow);
    header.appendChild(ocrEl('span', 'cat-group-label', authorKey || (ocrGroupMode === 'category' ? 'بدون تصنيف' : 'بدون مؤلف')));
    var children = ocrEl('div', 'cat-group-children');

    var open = !!term || !!ocrOpenGroups[ocrOpenKey(authorKey)];     // a filter force-expands what it matches, like the categories curtain
    children.classList.toggle('hidden', !open);
    arrow.textContent = open ? '−' : '+';

    docs.forEach(function(d) { children.appendChild(buildOcrBookNode(d, term)); });

    ocrMakeActivatable(header, function() {
        var hidden = children.classList.toggle('hidden');
        arrow.textContent = hidden ? '+' : '−';
        if (hidden) delete ocrOpenGroups[ocrOpenKey(authorKey)]; else ocrOpenGroups[ocrOpenKey(authorKey)] = true;
    });
    wrap.appendChild(header);
    wrap.appendChild(children);
    return wrap;
}

function buildOcrBookNode(d, term) {
    var node = ocrEl('div', 'ocr-book' + (d.pdf_missing ? ' ocr-missing' : ''));
    node.dataset.ocrId = d.id;
    var row = ocrEl('div', 'ocr-book-row');
    var arrow = ocrEl('span', 'ocr-book-arrow');
    var title = ocrEl('span', 'ocr-book-title', ocrDocLabel(d));
    title.title = d.title;
    row.appendChild(arrow);
    row.appendChild(title);
    var openBtn = ocrEl('button', 'ocr-open-btn', '↗');
    openBtn.type = 'button';
    openBtn.title = d.pdf_missing ? 'ملف PDF غير موجود في المسار المحفوظ' : 'فتح الكتاب';
    openBtn.addEventListener('click', function(e) { e.stopPropagation(); ocrOpenDocument(d, null, e); });
    row.appendChild(openBtn);

    var tocWrap = ocrEl('div', 'ocr-toc');
    // Matched only through its TOC (title didn't match)? Show the matching entries, expanded.
    var titleMatches = ocrDocMatches(d, term);
    var entryFilter = (term && !titleMatches) ? term : '';
    var open = !!ocrOpenBooks[d.id] || !!entryFilter;
    tocWrap.classList.toggle('hidden', !open);
    arrow.textContent = open ? '−' : '+';
    if (open) fillOcrToc(d, tocWrap, entryFilter);

    ocrMakeActivatable(row, function() {
        var hidden = tocWrap.classList.toggle('hidden');
        arrow.textContent = hidden ? '+' : '−';
        if (hidden) {
            delete ocrOpenBooks[d.id];
        } else {
            ocrOpenBooks[d.id] = true;
            fillOcrToc(d, tocWrap, entryFilter);
        }
    });
    node.appendChild(row);
    node.appendChild(tocWrap);
    return node;
}

// Fills a book's TOC list. Shows the cached (or previous, while refreshing) TOC at once when there is one,
// and fetches the fresh one when the cache is empty.
function fillOcrToc(d, tocWrap, entryFilter) {
    var have = ocrCachedToc(d);
    if (have) renderOcrTocEntries(d, tocWrap, have, entryFilter);
    else { tocWrap.textContent = ''; tocWrap.appendChild(ocrEl('div', 'ocr-msg', 'جارٍ تحميل الفهرس...')); }
    if (ocrStructCache[d.id]) return;
    ocrLoadStructure(d).then(function(s) {
        if (tocWrap.isConnected) renderOcrTocEntries(d, tocWrap, s.toc, entryFilter);
    }, function(err) {
        console.error(err);
        if (!tocWrap.isConnected || have) return;
        tocWrap.textContent = '';
        var msg = ocrEl('div', 'ocr-msg', 'تعذّر تحميل الفهرس');
        var retry = ocrEl('button', null, 'إعادة المحاولة');
        retry.type = 'button';
        retry.addEventListener('click', function() { fillOcrToc(d, tocWrap, entryFilter); });
        msg.appendChild(retry);
        tocWrap.appendChild(msg);
    });
}

function renderOcrTocEntries(d, tocWrap, toc, entryFilter) {
    tocWrap.textContent = '';
    var entries = entryFilter
        ? toc.filter(function(t) { return ocrTextMatches(t.text, entryFilter); })
        : toc;
    if (!entries.length) {
        tocWrap.appendChild(ocrEl('div', 'ocr-empty', toc.length ? 'لا نتائج' : 'لا يوجد فهرس لهذا الكتاب'));
        return;
    }
    var frag = document.createDocumentFragment();
    entries.forEach(function(t) {
        var item = ocrEl('div', 'ocr-toc-item');
        item.dataset.seq = t.seq;
        item.style.paddingInlineStart = '8px';      // no indentation by heading level
        item.appendChild(ocrEl('span', 'ocr-toc-text', t.text));
        item.title = ocrPageLabel(t.printed_page, false, t.pdf_page, d.page_count);
        ocrMakeActivatable(item, function(e) { ocrOpenDocument(d, t, e); });
        frag.appendChild(item);
    });
    tocWrap.appendChild(frag);
    updateOcrCurrentMarks();        // the followed heading may be among the rows just built
}
// ══════════════════════════════════════════════════════════════
//  OCR CURTAIN — END
// ══════════════════════════════════════════════════════════════

// ══════════════════════════════════════════════════════════════
//  SCANNED READER (Step 4) — BEGIN
// ══════════════════════════════════════════════════════════════
// A scanned PDF document (from the OCR database, via ocr_search_bp.py) opens
// as a first-class reader tab: tab.type === 'scanned', tab.bookId === its
// reserved OCR id. The tab mechanism is the library's own (Ctrl+click on the
// OCR panel's rows = new tab, plain click = replace the active tab), but the
// content is a PDF.js viewer (PdfPane.create, pdf-viewer.js) that takes the
// full reader width instead of slides in #book-content.
//
// Page numbers: the PDF page is the ONLY page identity (tab.ocrPdfPage, the
// viewer, persistence). The printed page is looked up from the document's
// structure (/api/ocr/books/<id>/structure -> pages.rows) purely for display
// (label, jump box, text-panel header) -- the two are never mixed up.
//
// The panel's TOC follows the viewer: the viewer reports its current page
// (onPageChange), setOcrCurrentPage() marks the heading that page falls under.
//
// Highlights: tab.ocrQuery (the search query as typed) is sent to
// /api/ocr/highlight/<db id>/<pdf page>, which returns word boxes as fractions
// of the page; the viewer draws them over the page. A plain open from the
// panel has no query, so nothing is highlighted. The search / Ask / citation
// steps open a hit by dispatching 'ocr:open' with detail.query (and pdfPage).
var ScannedPane = null;          // PdfPane.create() instance, made in setupScannedReader()
var scannedEls = {};
var scannedViewShown = false;
var scannedLoadSeq = 0;          // supersedes stale async loads (tab switched / document replaced meanwhile)
var scannedTextSeq = 0;
var scannedTextTimer = null;
var scannedFlashTimer = null;
var scannedRelinkBusy = false;
var ocrCurrent = { id: null, page: null };
var ocrPinnedToc = null;         // {id, seq, page}: the TOC row the user clicked; wins over the page-based guess while the viewer is on its page
var ocrLastMarkedKey = '';
var scannedPageGuard = null;     // {page, until}: ignores the viewer's transient page reports while a saved page is being restored

function getScannedTab() {
    var t = getActiveTab();
    return isScannedTab(t) ? t : null;
}

function setupScannedReader() {
    var $ = function(id) { return document.getElementById(id); };
    scannedEls = {
        view: scannedView, viewer: $('scanned-viewer'), label: $('scanned-page-label'),
        jumpMode: $('scanned-jump-mode'), jumpInput: $('scanned-jump-input'), jumpBtn: $('scanned-jump-btn'),
        zoomOut: $('scanned-zoom-out'), zoomIn: $('scanned-zoom-in'), zoomLabel: $('scanned-zoom-label'),
        fitBtn: $('scanned-fit-btn'), textToggle: $('scanned-text-toggle'), hlToggle: $('scanned-hl-toggle'),
        flash: $('scanned-flash'), textPanel: $('scanned-text-panel'), textHead: $('scanned-text-head'),
        textBody: $('scanned-text-body'), message: $('scanned-message'), messageText: $('scanned-message-text'),
        relinkBtn: $('scanned-relink-btn'), retryBtn: $('scanned-retry-btn')
    };
    // An older index.html (no #scanned-view) or pdf-viewer.js: leave 'ocr:open' unclaimed, so the panel says so.
    if (!scannedEls.view || !scannedEls.viewer || typeof PdfPane === 'undefined' || !PdfPane.create) return;

    ScannedPane = PdfPane.create({
        containerId: 'scanned-viewer',
        contentId: 'scanned-viewer-content',
        pageLabelId: 'scanned-page-label',
        baseUrl: function(id) { return '/api/ocr/books/' + id; },
        formatLabel: scannedFormatLabel,
        onPageChange: scannedOnPageChange,
        onZoomChange: scannedOnZoomChange,
        onError: scannedOnPdfError,      // a byte range could not be fetched after retries (pdf-viewer.js)
        arrowKeysStepPages: false,      // arrows scroll natively (zoomed pages are wider/taller than the frame); PageUp/PageDown step pages
        sidePadding: 12,
        rangeChunkSize: 1048576,        // scanned PDFs are huge and image-only: 1 MB ranges instead of 64 KB = far fewer round trips
        observeResize: true             // fit-width follows the frame (window resize, text panel opening)
    });
    ScannedPane.setHighlightProvider(scannedHighlightProvider);
    // Scrolling inside the page is saved too (debounced), so the exact spot survives tab switches and reopening the app.
    scannedEls.viewer.addEventListener('scroll', function() { if (scannedViewShown) scheduleTabsSave(); }, { passive: true });

    setupScannedSplitter();
    scannedEls.jumpBtn.addEventListener('click', scannedDoJump);
    // Previous / next page arrows
    function scannedStep(delta) {
        if (!ScannedPane.isLoaded()) return;
        var n = (ScannedPane.getCurrentPage() || 1) + delta;
        if (n < 1 || n > ScannedPane.getPageCount()) return;
        ScannedPane.goToPage(n);
    }
    document.getElementById('scanned-next-btn').addEventListener('click', function() { scannedStep(1); });
    document.getElementById('scanned-prev-btn').addEventListener('click', function() { scannedStep(-1); });
    scannedEls.jumpInput.addEventListener('keydown', function(e) { if (e.key === 'Enter') scannedDoJump(); });
    scannedEls.zoomOut.addEventListener('click', function() { scannedUserZoomUntil = Date.now() + 500; ScannedPane.zoomBy(1 / 1.2); });
    scannedEls.zoomIn.addEventListener('click', function() { scannedUserZoomUntil = Date.now() + 500; ScannedPane.zoomBy(1.2); });
    scannedEls.fitBtn.addEventListener('click', function() { scannedUserZoomUntil = Date.now() + 500; ScannedPane.fitWidth(); });
    scannedEls.textToggle.addEventListener('click', function() {
        var tab = getScannedTab();
        if (!tab) return;
        tab.ocrTextPanel = !tab.ocrTextPanel;
        scannedEls.textPanel.classList.toggle('hidden', !tab.ocrTextPanel);
        scannedEls.textToggle.classList.toggle('active-toggle', tab.ocrTextPanel);
        if (tab.ocrTextPanel) scannedRefreshText(ScannedPane.getCurrentPage() || tab.ocrPdfPage, true);
        scheduleTabsSave();
    });
    scannedEls.hlToggle.addEventListener('click', function() {
        var tab = getScannedTab();
        if (!tab) return;
        tab.ocrHighlight = !(tab.ocrHighlight !== false);
        scannedEls.hlToggle.classList.toggle('active-toggle', tab.ocrHighlight);
        ScannedPane.setHighlightsEnabled(tab.ocrHighlight);
        scheduleTabsSave();
    });
    scannedEls.relinkBtn.addEventListener('click', scannedRelink);
    scannedEls.retryBtn.addEventListener('click', function() {
        var tab = getScannedTab();
        if (!tab) return;
        delete ocrStructCache[tab.bookId];
        delete ocrStructLast[tab.bookId];
        activateScannedTab(tab, { pdfPage: tab.ocrPdfPage });
    });

    // The OCR panel fires this cancelable event for every document/heading click (see ocrOpenDocument).
    document.addEventListener('ocr:open', function(e) {
        var d = e && e.detail;
        if (!d || typeof d.id !== 'number') return;
        e.preventDefault();             // claimed
        openScannedDocument(d);
    });
}

// ── Opening ──
// detail = { id, title, volume, pdfPage, printedPage, query, newTab, ... } (see ocrOpenDocument).
function openScannedDocument(d) {
    var newTab = !!d.newTab;
    var jump = { pdfPage: d.pdfPage != null ? d.pdfPage : null, printedPage: d.printedPage != null ? d.printedPage : null };
    var query = d.query ? String(d.query) : null;
    var title = ocrDocLabel({ title: d.title || '', volume: d.volume || '' });

    if (newTab) {
        // Same as openBook's new-tab branch: a fresh tab starts with its own clean sidebar state.
        openNewTab();
        getActiveTab().treeState = { root: 'main', curtainOpen: false, main: null, cat: null };
    }
    var tab = getActiveTab();

    // This document is already on screen in this tab: just move within it.
    if (!newTab && isScannedTab(tab) && tab.bookId === d.id && ScannedPane.isLoaded()) {
        tab.ocrQuery = query;
        ScannedPane.refreshHighlights();
        if (jump.pdfPage != null || jump.printedPage != null) {
            var page = scannedResolvePage(ocrStructureFor(d.id), jump, ScannedPane.getPageCount());
            ScannedPane.goToPage(page);
            if (query) ScannedPane.revealHighlightOnPage(page);
        } else if (scannedEls.viewer.focus) {
            scannedEls.viewer.focus();
        }
        scheduleTabsSave();
        return;
    }

    becomeScannedTab(tab, d.id, title, query);
    recordBookRead(d.id);
    renderTabStrip();
    restoreActiveTabTreeState();        // -> restoreScannedTabSidebar: clears tree highlights, applies this tab's filter boxes
    activateScannedTab(tab, jump);
    scheduleTabsSave();
}

// The active tab (a library tab, or another scanned one) becomes this scanned document, in place.
function becomeScannedTab(tab, id, title, query) {
    tab.renderToken++;                  // cancels any in-flight library load/render for this tab
    tab.type = 'scanned';
    tab.bookId = id;
    tab.title = title;
    tab.slidesData = [];
    tab.bookStructure = [];
    tab.scrollPos = null;
    tab.pdfPaneActive = false;
    tab.pdfLinked = false;
    tab.pdfLastKnownPage = null;
    tab.pdfPaneState = null;
    tab.focusState = null;
    tab.ocrPdfPage = null;
    tab.ocrOffset = 0;
    tab.ocrZoom = uiStateGet(UI_STATE_OCR_ZOOM_KEY, 1) || 1;     // new scanned document: start at the last chosen zoom
    tab.ocrQuery = query || null;
    tab.ocrGone = false;
    bookContent.innerHTML = '';
}

// ...and the reverse: a library book opened in place over a scanned tab (see loadBookContent).
function becomeLibraryTab(tab) {
    tab.type = 'library';
    tab.ocrPdfPage = null;
    tab.ocrZoom = 1;
    tab.ocrQuery = null;
    tab.ocrGone = false;
}

// The sidebar of a scanned tab: it owns no tree selection, so both trees are simply reset to fresh and the
// tab's categories-curtain/filter-box state applied. Synchronous, so nothing is ever "in flight" for the saver.
function restoreScannedTabSidebar(tab) {
    var token = ++treeRestoreToken;
    treeRestoreDoneToken = token;
    var ts = getTabTreeState(tab);
    exitAllFocusViews();
    tab.focusState = null;
    resetTreeToFresh(bookTree);
    resetTreeToFresh(catTree);
    mainActiveHeading.clear();
    catActiveHeading.clear();
    setCatCurtainOpen(!!ts.curtainOpen);
    applyTabFilterBoxes(tab);
    return Promise.resolve();
}

// ── Showing / hiding the reader area ──
// The greyed-out top-bar controls: font and tashkeel act on slide text; the linked-PDF split view is moot (the PDF
// IS the reader). #btn-pdf-toggle's disabled state is owned by applyTabPdfDom/refreshPdfLinkStatus, not here.
function applyScannedChrome(on) {
    var tip = 'لا ينطبق على الوثائق الممسوحة';
    [[fontSelector, true], [document.getElementById('btn-tashkeel'), true], [document.getElementById('btn-pdf-toggle'), false]].forEach(function(pair) {
        var el = pair[0];
        if (!el) return;
        if (on) {
            if (el.dataset.scannedPrevTitle === undefined) el.dataset.scannedPrevTitle = el.title || '';
            el.classList.add('scanned-disabled');
            if (pair[1]) el.disabled = true;
            el.title = tip;
        } else {
            el.classList.remove('scanned-disabled');
            if (pair[1]) el.disabled = false;
            if (el.dataset.scannedPrevTitle !== undefined) {
                el.title = el.dataset.scannedPrevTitle;
                delete el.dataset.scannedPrevTitle;
            }
        }
    });
}

function showScannedView(tab) {
    scannedViewShown = true;
    welcome.classList.add('hidden');
    bookContent.classList.add('hidden');
    scannedEls.view.classList.remove('hidden');
    reader.classList.add('reader-scanned');
    applyScannedChrome(true);
    applyTabPdfDom(tab);                // split view off + button disabled (tab.pdfLinked is false)
    scannedEls.textPanel.classList.toggle('hidden', !tab.ocrTextPanel);
    scannedEls.textToggle.classList.toggle('active-toggle', !!tab.ocrTextPanel);
    scannedEls.hlToggle.classList.toggle('active-toggle', tab.ocrHighlight !== false);
    scannedEls.textHead.textContent = '';
    scannedEls.textBody.textContent = '';
    scannedEls.label.textContent = '';
    ScannedPane.setHighlightsEnabled(tab.ocrHighlight !== false);
    ScannedPane.setZoom(tab.ocrZoom || 1);
}

function leaveScannedView() {
    if (!scannedViewShown) return;
    scannedViewShown = false;
    scannedLoadSeq++;                   // drop whatever load was still in flight
    scannedTextSeq++;
    scannedPageGuard = null;
    if (ScannedPane) ScannedPane.unload();      // release the PDF's buffers
    scannedEls.view.classList.add('hidden');
    reader.classList.remove('reader-scanned');
    scannedSetMessage(null);
    applyScannedChrome(false);
    setOcrCurrentPage(null, null);
}

// Makes the active scanned tab's document appear: structure first (printed-page labels, TOC, missing-file flag),
// then the PDF at the wanted page. jump = { pdfPage, printedPage } for an explicit target; without one the tab's
// own last page is restored (session restore / tab switch).
function activateScannedTab(tab, jump) {
    jump = jump || {};
    if (!ScannedPane) return;
    var id = tab.bookId;
    var seq = ++scannedLoadSeq;
    ScannedPane.unload();               // one document at a time (PdfPane.load does not release the previous one)
    showScannedView(tab);
    scannedSetMessage('جارٍ تحميل الوثيقة...', { loading: true });
    var explicit = (jump.pdfPage != null || jump.printedPage != null);

    ocrLoadStructure({ id: id }).then(function(s) {
        if (seq !== scannedLoadSeq) return;
        var page = scannedResolvePage(s, explicit ? jump : { pdfPage: tab.ocrPdfPage }, 0);
        tab.ocrPdfPage = page;
        if (explicit) tab.ocrOffset = 0;        // an explicit jump (TOC, search, citation) lands on the page's top
        if (tab.ocrGone) { tab.ocrGone = false; renderTabStrip(); }
        scannedRefreshTabTitle(tab);
        if (ocrPinnedToc && ocrPinnedToc.id === id) ocrPinnedToc.until = Date.now() + 2500;
        setOcrCurrentPage(id, page);
        ocrRevealDocument(id);
        if (s.pdf_missing) {
            scannedShowMissing('ملف PDF لهذه الوثيقة غير موجود في المسار المحفوظ.');
            return;
        }
        return scannedLoadPdf(tab, page, seq, explicit && !!tab.ocrQuery);
    }, function(err) {
        if (seq !== scannedLoadSeq) return;
        console.error(err);
        if (err && err.status === 404) {
            // Removed from the OCR database: keep the tab (and its saved PDF page, in case the document comes
            // back) but say so, mark it, and offer to close it.
            delete ocrStructCache[id];
            delete ocrStructLast[id];
            setOcrCurrentPage(null, null);
            if (!tab.ocrGone) { tab.ocrGone = true; renderTabStrip(); }
            scannedSetMessage('هذه الوثيقة لم تعد موجودة في قاعدة بيانات المستندات الممسوحة.', { close: true });
        } else {
            scannedSetMessage('تعذّر تحميل بيانات الوثيقة الممسوحة.', { retry: true });
        }
    });
}

// The viewer gave up on a PDF byte range of an already-open document: say so, with a retry that reloads it.
function scannedOnPdfError(err) {
    if (!getScannedTab()) return;
    scannedSetMessage('انقطع تحميل ملف PDF' + (err && err.message ? ': ' + err.message : '.'), { retry: true });
}

function scannedLoadPdf(tab, page, seq, reveal) {
    scannedPageGuard = { page: page, until: Date.now() + 2500 };
    return ScannedPane.load(tab.bookId, page, tab.ocrOffset || 0).then(function() {
        if (seq !== scannedLoadSeq) return;
        if (reveal) ScannedPane.revealHighlightOnPage(page);     // opened from a search hit: show the matched word
        scannedSetMessage(null);
        ScannedPane.refreshLabel();
        scannedRefreshText(tab.ocrPdfPage || page, true);
    }).catch(function(err) {
        if (seq !== scannedLoadSeq) return;
        if (err && err.code === 'pdf_missing') {
            scannedShowMissing(err.message);
        } else {
            console.error('scanned PDF load failed:', err);
            scannedSetMessage('تعذّر فتح ملف PDF' + (err && err.message ? ': ' + err.message : '.'), { retry: true });
        }
    });
}

// PDF page to land on. A PDF page always wins; a printed page is only a way of naming one (first non-suspect
// occurrence, per the structure endpoint); otherwise page 1. `total` (optional) clamps to the real page count.
function scannedResolvePage(s, jump, total) {
    var page = null;
    if (jump.pdfPage != null) {
        page = jump.pdfPage;
    } else if (jump.printedPage != null && s && s.printed_to_pdf && s.printed_to_pdf[String(jump.printedPage)] != null) {
        page = s.printed_to_pdf[String(jump.printedPage)];
    }
    if (page == null) page = 1;
    var n = total || (s && s.total_pages) || 0;
    if (n && page > n) page = n;
    if (page < 1) page = 1;
    return page;
}

// ── Message overlay (loading / missing PDF / errors) ──
function scannedSetMessage(text, o) {
    var m = scannedEls.message;
    if (!m) return;
    o = o || {};
    if (text == null) { m.classList.add('hidden'); return; }
    scannedEls.messageText.textContent = text;
    m.classList.toggle('scanned-loading', !!o.loading);
    scannedEls.relinkBtn.classList.toggle('hidden', !o.relink);
    scannedEls.retryBtn.classList.toggle('hidden', !o.retry);
    scannedEnsureCloseBtn().classList.toggle('hidden', !o.close);
    m.classList.remove('hidden');
}

function scannedShowMissing(serverMessage) {
    scannedSetMessage((serverMessage || 'ملف PDF لهذه الوثيقة غير موجود.') + '\nيمكنك ربط الوثيقة بملف PDF موجود على هذا الجهاز.', { relink: true });
}

// Relink: pick a file with the native dialog the linked-PDF feature already uses (/api/pick_pdf), then point the
// document at it. Only books.file_path of the OCR database changes; the PDF is referenced, never copied.
function scannedRelink() {
    var tab = getScannedTab();
    if (!tab || scannedRelinkBusy) return;
    var id = tab.bookId;
    scannedRelinkBusy = true;
    scannedEls.relinkBtn.disabled = true;
    fetch('/api/pick_pdf', { method: 'POST' })
        .then(function(res) { return res.json(); })
        .then(function(pick) {
            if (pick.status === 'cancelled') return null;
            if (pick.status !== 'ok' || !pick.path) throw new Error(pick.message || 'تعذّر فتح نافذة اختيار الملف');
            return fetch('/api/ocr/books/' + id + '/pdf_link', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ pdf_path: pick.path })
            }).then(function(res) {
                return res.json().then(function(d) {
                    if (!res.ok || d.status !== 'ok') throw new Error(d.message || 'تعذّر ربط الملف');
                    return d;
                });
            });
        })
        .then(function(linked) {
            if (!linked) return;
            if (linked.warning) {                       // linked, but not de-linearized: tell the user why it may be slow
                showJobToast(linked.warning);
                setTimeout(hideJobToast, 9000);
            }
            delete ocrStructCache[id];                  // its pdf_missing flag changed
            delete ocrStructLast[id];
            loadOcrLibrary(true);                       // refreshes the panel's "missing" marks
            var t = getScannedTab();
            if (t && t.bookId === id) activateScannedTab(t, { pdfPage: t.ocrPdfPage });
        })
        .catch(function(err) {
            console.error('relink failed:', err);
            scannedSetMessage('تعذّر ربط الملف: ' + (err && err.message ? err.message : ''), { relink: true });
        })
        .then(function() {
            scannedRelinkBusy = false;
            scannedEls.relinkBtn.disabled = false;
        });
}

// ── Removed documents / tab housekeeping ──
function scannedEnsureCloseBtn() {
    var b = document.getElementById('scanned-close-btn');
    if (!b) {
        b = document.createElement('button');
        b.id = 'scanned-close-btn';
        b.type = 'button';
        b.className = 'hidden';
        b.textContent = 'إغلاق هذا التبويب';
        b.addEventListener('click', scannedCloseGoneTab);
        document.getElementById('scanned-message-actions').appendChild(b);
    }
    return b;
}

// Closes the active (removed-document) tab; the last remaining tab cannot be closed, so it is reset to the
// welcome screen instead (and that empty state is allowed to overwrite the saved tab list).
function scannedCloseGoneTab() {
    var tab = getScannedTab();
    if (!tab) return;
    if (tabs.length > 1) {
        var n = closeTab(activeTabIndex);
        if (n !== null) switchActiveTabDOM(n);
        return;
    }
    leaveScannedView();
    var token = tab.renderToken + 1;
    var fresh = makeEmptyTab();
    Object.keys(fresh).forEach(function(k) { tab[k] = fresh[k]; });
    tab.renderToken = token;
    welcome.classList.remove('hidden');
    bookContent.classList.add('hidden');
    applyTabPdfDom(tab);
    restoreActiveTabTreeState();
    renderTabStrip();
    saveTabsToServer({ allowEmpty: true });
}

// A restored tab may carry a stale title (document renamed since); refresh it from the OCR list.
function scannedRefreshTabTitle(tab) {
    ocrFindDoc(tab.bookId).then(function(d) {
        if (!d || !isScannedTab(tab)) return;
        var t = ocrDocLabel(d);
        if (t && t !== tab.title) { tab.title = t; renderTabStrip(); scheduleTabsSave(); }
    });
}

// After the OCR list changed: flag scanned tabs whose document vanished (or came back), and re-run the active one.
function ocrMarkGoneTabs() {
    var live = {};
    ocrDocs.forEach(function(d) { live[d.id] = true; });
    var activeFlipped = false, changed = false;
    tabs.forEach(function(t, i) {
        if (!isScannedTab(t)) return;
        var gone = !live[t.bookId];
        if (!!t.ocrGone !== gone) {
            t.ocrGone = gone;
            changed = true;
            if (i === activeTabIndex) activeFlipped = true;
        }
    });
    if (changed) renderTabStrip();
    var at = getScannedTab();
    if (activeFlipped && at) activateScannedTab(at, { pdfPage: at.ocrPdfPage });
}

// ── Page label (printed first), page tracking, zoom ──
function ocrStructureFor(id) {
    return ocrStructCache[id] || ocrStructLast[id] || ocrStructStale[id] || null;
}

// { printed, suspect } for a PDF page, or null when unknown. printed is the number as printed on the page
// (null = the page carries none); suspect = the pipeline doubts the reading.
function ocrPageInfo(id, pdfPage) {
    var s = ocrStructureFor(id);
    if (!s || !s.pages || !s.pages.rows) return null;
    if (!s.byPdf) {
        s.byPdf = {};
        s.pages.rows.forEach(function(r) { s.byPdf[r[0]] = { printed: r[1], suspect: !!r[2] }; });
    }
    return s.byPdf[pdfPage] || null;
}

// Arabic-Indic digits for text that is not a DOM text node (tooltips, attributes).
function arDigits(v) {
    return (window.AD && AD.toArabic) ? AD.toArabic(String(v)) : String(v);
}

// "ص ٤ (بي دي إف ٥) من ٥٢٧" -- printed page, PDF page in brackets, optional total.
// printed == null -> "بلا رقم مطبوع (بي دي إف ٥) من ٥٢٧". Printed and PDF page stay two distinct numbers.
function ocrPageLabel(printed, suspect, pdfPage, total) {
    var head = (printed != null) ? 'ص ' + printed + (suspect ? ' (؟)' : '') : 'بلا رقم مطبوع';
    var out = head + ' (بي دي إف ' + pdfPage + ')';
    if (total) out += ' من ' + total;
    return arDigits(out);
}

function scannedFormatLabel(page, total) {
    var tab = getScannedTab();
    var info = tab ? ocrPageInfo(tab.bookId, page) : null;
    return ocrPageLabel(info ? info.printed : null, info ? info.suspect : false, page, total);
}

function scannedOnPageChange(page) {
    var tab = getScannedTab();
    if (!tab) return;
    if (scannedPageGuard) {
        // While a saved page is being restored the viewer may report page 1 first; that must not overwrite it.
        if (page === scannedPageGuard.page || Date.now() > scannedPageGuard.until) scannedPageGuard = null;
        else return;
    }
    tab.ocrPdfPage = page;
    setOcrCurrentPage(tab.bookId, page);
    scannedRefreshText(page, false);
    scheduleTabsSave();
}

function scannedOnZoomChange(mult) {
    var tab = getScannedTab();
    if (tab) { tab.ocrZoom = mult; scheduleTabsSave(); }
    if (Date.now() <= scannedUserZoomUntil) {          // a button press, not a programmatic restore/resize
        scannedUserZoomUntil = 0;
        uiStateSet(UI_STATE_OCR_ZOOM_KEY, mult);
    }
    scannedEls.zoomLabel.textContent = Math.round(mult * 100) + '%';
    scannedEls.fitBtn.classList.toggle('active-toggle', mult === 1);
    scannedEls.zoomOut.disabled = mult <= 0.5;
    scannedEls.zoomIn.disabled = mult >= 4;
}

function scannedFlash(msg) {
    var el = scannedEls.flash;
    if (!el) return;
    el.textContent = msg;
    el.classList.remove('hidden');
    if (scannedFlashTimer) clearTimeout(scannedFlashTimer);
    scannedFlashTimer = setTimeout(function() { el.classList.add('hidden'); }, 4000);
}

// Jump box: a printed page (default; via the structure's printed->PDF map) or a PDF page.
function scannedDoJump() {
    var tab = getScannedTab();
    if (!tab || !ScannedPane.isLoaded()) return;
    var raw = scannedEls.jumpInput.value.trim();
    var n = parseInt(window.AD ? AD.toWestern(raw) : raw, 10);
    if (!n || n < 1) return;
    var pdfPage = null;
    if (scannedEls.jumpMode.value === 'pdf') {
        pdfPage = Math.min(n, ScannedPane.getPageCount());
    } else {
        var s = ocrStructureFor(tab.bookId);
        var mapped = s && s.printed_to_pdf ? s.printed_to_pdf[String(n)] : null;
        if (mapped == null) { scannedFlash('لا توجد صفحة مطبوعة بالرقم ' + n); return; }
        pdfPage = mapped;
        if (s.duplicate_printed && s.duplicate_printed.indexOf(n) !== -1) {
            scannedFlash('الرقم ' + arDigits(n) + ' مكرَّر في الوثيقة؛ انتقلتُ إلى أول ظهور له (بي دي إف ' + arDigits(mapped) + ')');
        }
    }
    ScannedPane.goToPage(pdfPage);
    scannedEls.jumpInput.value = '';
    scannedEls.jumpInput.blur();
}

// ── Highlights ──
// The highlight endpoint is keyed by the OCR database's own book id (reserved id - id_base).
function ocrEnsureIdBase() {
    if (ocrIdBase != null) return Promise.resolve(ocrIdBase);
    return loadOcrLibrary(true).then(function() { return ocrIdBase; });
}

function scannedHighlightProvider(id, pageNum) {
    var tab = getScannedTab();
    if (!tab || tab.bookId !== id || !tab.ocrQuery) return Promise.resolve([]);
    var q = tab.ocrQuery;
    return ocrEnsureIdBase().then(function(base) {
        if (base == null) return [];
        return fetch('/api/ocr/highlight/' + (id - base) + '/' + pageNum + '?q=' + encodeURIComponent(q))
            .then(function(res) { return res.ok ? res.json() : null; })
            .then(function(d) { return (d && d.status === 'ok' && Array.isArray(d.boxes)) ? d.boxes : []; });
    });
}

// ── Machine-extracted text panel (off by default) ──
function scannedRefreshText(page, immediate) {
    var tab = getScannedTab();
    if (!tab || !tab.ocrTextPanel || !page) return;
    if (scannedTextTimer) clearTimeout(scannedTextTimer);
    var id = tab.bookId;
    var run = function() { scannedTextTimer = null; scannedFetchText(id, page); };
    if (immediate) run(); else scannedTextTimer = setTimeout(run, 200);
}

function scannedFetchText(id, page) {
    var seq = ++scannedTextSeq;
    scannedEls.textBody.classList.add('scanned-text-dim');
    fetch('/api/ocr/books/' + id + '/page/' + page + '/text')
        .then(function(res) { return res.json().then(function(d) { return { ok: res.ok, d: d }; }); })
        .then(function(r) {
            if (seq !== scannedTextSeq) return;
            scannedEls.textBody.classList.remove('scanned-text-dim');
            if (!r.ok || r.d.status !== 'ok') {
                scannedEls.textHead.textContent = '';
                scannedEls.textBody.textContent = (r.d && r.d.message) || 'تعذّر تحميل نص الصفحة.';
                return;
            }
            var d = r.d;
            var head = ocrPageLabel(d.printed_page, d.printed_suspect, d.pdf_page, null);
            if (d.human_corrected) head += ' — مصحَّح يدوياً';
            scannedEls.textHead.textContent = head;
            scannedEls.textBody.textContent = d.text || 'لم يُستخرج نص هذه الصفحة بعد.';
            scannedEls.textBody.scrollTop = 0;
        })
        .catch(function(err) {
            if (seq !== scannedTextSeq) return;
            console.error('scanned page text failed:', err);
            scannedEls.textBody.classList.remove('scanned-text-dim');
            scannedEls.textBody.textContent = 'تعذّر تحميل نص الصفحة.';
        });
}

// Re-reads the open document's structure after the OCR library changed (labels and TOC marks stay current).
function scannedRefreshStructure() {
    var tab = getScannedTab();
    if (!tab || !ScannedPane) return;
    ocrLoadStructure({ id: tab.bookId }).then(function() {
        if (getScannedTab() !== tab) return;
        ScannedPane.refreshLabel();
        updateOcrCurrentMarks();
    }, function() {});
}

// ── The OCR panel follows the reader ──
// Marks the document being read (.ocr-current) and, for a book, the TOC heading its current page falls under
// (.ocr-toc-active: the last heading starting on or before the page). The marks are re-applied after every panel
// render (renderOcrPanel / renderOcrTocEntries), because the panel rebuilds its rows.
function setOcrCurrentPage(id, page) {
    // Right after a TOC click the viewer settles on a page that may differ from the entry's pdf_page (min-visible page,
    // scroll animation, clamping): adopt what it reports during that short window as the pinned entry's page.
    if (ocrPinnedToc && ocrPinnedToc.id === id && page != null && Date.now() < ocrPinnedToc.until) ocrPinnedToc.page = page;
    ocrCurrent.id = id;
    ocrCurrent.page = page;
    updateOcrCurrentMarks();
}

function ocrCurrentTocEntry(toc, page) {
    var best = null;
    (toc || []).forEach(function(t) {
        if (t.pdf_page != null && t.pdf_page <= page && (!best || t.pdf_page >= best.pdf_page)) best = t;
    });
    return best;
}

function updateOcrCurrentMarks() {
    if (!ocrCurtain) return;
    Array.prototype.forEach.call(ocrCurtain.querySelectorAll('.ocr-toc-active, .ocr-current'), function(n) {
        n.classList.remove('ocr-toc-active');
        n.classList.remove('ocr-current');
    });
    var id = ocrCurrent.id;
    if (id == null) { ocrLastMarkedKey = ''; return; }
    var node = ocrCurtain.querySelector('[data-ocr-id="' + id + '"]');
    if (node) node.classList.add('ocr-current');
    var s = ocrStructureFor(id);
    if (!s) {
        ocrLoadStructure({ id: id }).then(function() { if (ocrCurrent.id === id) updateOcrCurrentMarks(); }, function() {});
        return;
    }
    var entry = null;
    if (ocrPinnedToc && ocrPinnedToc.id === id && ocrCurrent.page === ocrPinnedToc.page) {
        entry = (s.toc || []).find(function(t) { return t.seq === ocrPinnedToc.seq; }) || null;
    }
    if (!entry) entry = ocrCurrentTocEntry(s.toc, ocrCurrent.page);
    if (!entry || !node) return;
    var item = node.querySelector('.ocr-toc-item[data-seq="' + entry.seq + '"]');
    if (!item) return;
    item.classList.add('ocr-toc-active');
    var key = id + ':' + entry.seq;
    if (key !== ocrLastMarkedKey) {
        ocrLastMarkedKey = key;
        if (isOcrCurtainOpen() && item.offsetParent !== null && item.scrollIntoView) item.scrollIntoView({ block: 'nearest' });
    }
}

// When a document opens while the panel is open, expand its author group and TOC so the followed heading is visible.
function ocrRevealDocument(id) {
    if (!ocrLoaded || !isOcrCurtainOpen()) return;
    var d = null;
    ocrDocs.forEach(function(x) { if (x.id === id) d = x; });
    if (!d || d.kind === 'article') return;
    var gk = ocrOpenKey(ocrGroupKeyOf(d));
    var changed = !ocrOpenBooks[d.id] || !ocrOpenGroups[gk];
    ocrOpenBooks[d.id] = true;
    ocrOpenGroups[gk] = true;
    if (changed) renderOcrPanel();
}
// ══════════════════════════════════════════════════════════════
//  SCANNED READER — END
// ══════════════════════════════════════════════════════════════

// ── Categories tree data + rendering ──
var catTreeData = null;   // raw {subject_groups, author_groups} from the API
var catTreeLoaded = false;
var catTreeLoadPromise = null; // in-flight load, so callers can wait on it instead of polling

function loadCatTree() {
    // Captured here, before the loading-spinner wipe below destroys the
    // real DOM — capturing inside renderCatTree() itself would be too
    // late, since by the time the fetch resolves and renderCatTree() runs,
    // catTree would already contain only the loading message, not
    // whatever was actually expanded/highlighted a moment ago.
    var savedState = captureTreeState(catTree);
    catTree.innerHTML = '<div class="loading-msg">جارٍ التحميل...</div>';
    var p = fetch('/api/categories/tree')
        .then(function(res) {
            if (!res.ok) throw new Error('Categories fetch failed: ' + res.status);
            return res.json();
        })
        .then(function(data) {
            catTreeData = data;
            catTreeLoaded = true;
            renderCatTree(data, savedState);
        })
        .catch(function(err) {
            console.error(err);
            catTree.innerHTML = '<div class="loading-msg">حدث خطأ في تحميل التصنيفات</div>';
        })
        .then(function() {
            if (catTreeLoadPromise === p) catTreeLoadPromise = null;
        });
    catTreeLoadPromise = p;
    return p;
}

function renderCatTree(data, savedState) {
    if (savedState === undefined) savedState = captureTreeState(catTree);
    catTree.innerHTML = '';

    data.subject_groups.forEach(function(group) {
        catTree.appendChild(buildCatGroupNode(group));
    });

    if (data.author_groups.length) {
        var divider = document.createElement('div');
        divider.className = 'cat-author-divider';
        catTree.appendChild(divider);

        data.author_groups.forEach(function(group) {
            catTree.appendChild(buildCatGroupNode(group));
        });
    }
    restoreTreeState(catTree, savedState);
}

// One category/author node: a collapsible header + its book list.
// Structure mirrors the existing #book-tree's parent/children idiom
// (a toggle arrow, a children wrapper starting collapsed) but is a fully
// separate, self-contained renderer -- #cat-tree never touches
// #book-tree's DOM or state.
function buildCatGroupNode(group) {
    var wrap = document.createElement('div');
    wrap.className = 'cat-group';

    var header = document.createElement('div');
    header.className = 'cat-group-header';
    header.innerHTML =
        '<span class="cat-group-arrow">+</span>' +
        '<span class="cat-group-label">' + escapeHtml(group.label) + '</span>' +
        '<span class="cat-group-count">' + group.books.length + '</span>';

    var childrenWrap = document.createElement('div');
    childrenWrap.className = 'cat-group-children hidden';

    group.books.forEach(function(book) {
        childrenWrap.appendChild(buildCatBookNode(book));
    });

    header.addEventListener('click', function() {
        var isHidden = childrenWrap.classList.toggle('hidden');
        header.querySelector('.cat-group-arrow').textContent = isHidden ? '+' : '−';
    });

    wrap.appendChild(header);
    wrap.appendChild(childrenWrap);
    return wrap;
}

// A book node: single-part books render as one createTreeNode (real
// on-demand nested TOC headings via loadBookStructure, plus the ↳ focus
// icon) -- the SAME function and behavior the main #book-tree uses, not
// a reimplementation. Multi-part books reuse createVolumeGroupNode the
// same way, so parts nest and expand exactly like the main tree's
// multi-volume books do.
//
// Both functions expect book-row objects shaped like /api/books: they
// read has_db/has_embeddings/embedded_slides/total_slides to render
// indicator icons. Per the design decision (skip those icons in the
// curtain, keep expand/collapse + nested headings + focus), those are
// passed as falsy/zero -- has_db defaults to false (renders the dim ❌,
// which IS visible; see note below) and has_embeddings/embedded_slides
// default to 0/false (renders the dim ○). These icons are not truly
// "skipped" by createTreeNode itself (it always renders them), so a thin
// CSS rule hides them specifically inside #cat-tree -- see .cat-tree
// .db-indicator, .embed-indicator in style.css.
function buildCatBookNode(book) {
    if (book.parts.length > 1) {
        var rows = book.parts.map(function(part) {
            return {
                id: part.id, title: part.title, folder: book.folder,
                author: book.author,
                has_db: false, has_embeddings: false, has_pdf_link: false,
                embedded_slides: 0, total_slides: 0,
            };
        });
        return createVolumeGroupNode(rows);
    }

    var part = book.parts[0];
    return createTreeNode({
        id: part.id, title: book.title, author: book.author,
        has_db: false, has_embeddings: false, has_pdf_link: false,
        embedded_slides: 0, total_slides: 0,
    }, false);
}

// ── Universal filter-as-you-type ──
// Searches book titles across ALL groups at once (not scoped to whichever
// group is currently expanded), per the earlier decision that a
// category-scoped-only filter forces guessing which group to open first.
// Matching groups/books are shown and force-expanded; non-matching ones
// are hidden entirely -- same show/hide-by-class approach as the existing
// #toc-search-input filter.
function setupCatSearch() {
    if (!catSearchInput) return;

    catSearchInput.addEventListener('input', debounce(function() {
        var term = catSearchInput.value.trim().toLowerCase();
        if (getActiveTab()) getActiveTab().catFilterText = catSearchInput.value;
        scheduleTabsSave();
        catSearchClear.classList.toggle('hidden', term.length === 0);
        filterCatTree(term);
    }, 150));

    catSearchClear.addEventListener('click', function() {
        catSearchInput.value = '';
        if (getActiveTab()) getActiveTab().catFilterText = '';
        scheduleTabsSave();
        catSearchClear.classList.add('hidden');
        filterCatTree('');
        catSearchInput.focus();
    });
}

function filterCatTree(term, opts) {
    var groups = catTree.querySelectorAll('.cat-group');

    if (!term) {
        groups.forEach(function(g) {
            g.classList.remove('hidden');
            g.querySelectorAll('.tree-node, .volume-group').forEach(function(n) {
                n.classList.remove('hidden');
            });
            // preserveExpansion: a tab restore re-applies the (empty)
            // filter only to clear hiding -- it must not undo the
            // expansion the restore just rebuilt.
            if (!(opts && opts.preserveExpansion)) {
                g.querySelector('.cat-group-children').classList.add('hidden');
                g.querySelector('.cat-group-arrow').textContent = '+';
            }
        });
        return;
    }

    groups.forEach(function(g) {
        var childrenWrap = g.querySelector('.cat-group-children');
        var anyMatch = false;

        // Top-level children here are createTreeNode's own output:
        // either a plain .tree-node (single-part book) or a
        // .volume-group (multi-part book) -- same shape #book-tree uses.
        childrenWrap.querySelectorAll(':scope > .tree-node, :scope > .volume-group').forEach(function(bookNode) {
            var titleEl = bookNode.classList.contains('volume-group')
                ? bookNode.querySelector('.volume-group-title')
                : bookNode.querySelector('.tree-label');
            var isMatch = titleEl && AD.norm(titleEl.textContent).indexOf(AD.norm(term)) !== -1;
            bookNode.classList.toggle('hidden', !isMatch);
            if (isMatch) anyMatch = true;
        });

        g.classList.toggle('hidden', !anyMatch);
        if (anyMatch) {
            childrenWrap.classList.remove('hidden');
            g.querySelector('.cat-group-arrow').textContent = '−';
        }
    });
}

// ── Sidebar Search ──
// Lives permanently in the sidebar (replacing the old popup): searches book
// titles, imported/inline TOC headings, and page body text, with yellow-
// highlighted snippets. Clicking a result navigates to it but deliberately
// leaves the results panel exactly as it was, so it can be revisited
// afterwards to try other results without re-searching.
function setupSidebarSearch() {
    document.querySelectorAll('.scope-btn').forEach(function(btn) {
        btn.addEventListener('click', function() {
            document.querySelectorAll('.scope-btn').forEach(function(b) { b.classList.remove('active'); });
            btn.classList.add('active');
            searchScope = btn.dataset.scope;
            lblSearchAllVolumes.classList.toggle('hidden', searchScope !== 'current');
            var q = sidebarSearchInput.value.trim();
            if (q.length >= 2) performSidebarSearch(q);
        });
    });

    chkSearchAllVolumes.addEventListener('change', function() {
        var q = sidebarSearchInput.value.trim();
        if (q.length >= 2) performSidebarSearch(q);
    });

    sidebarSearchInput.addEventListener('input', debounce(function() {
        var q = sidebarSearchInput.value.trim();
        if (getActiveTab()) getActiveTab().sidebarSearchText = sidebarSearchInput.value;
        scheduleTabsSave();
        sidebarSearchClear.classList.toggle('hidden', q.length === 0);
        if (q.length < 2) {
            endSidebarSearchView();
            return;
        }
        performSidebarSearch(q);
    }, 350));

    sidebarSearchInput.addEventListener('keydown', function(e) {
        if (e.key === 'Enter' && !e.isComposing && isSemanticSearchActive()) {
            e.preventDefault();
            runSemanticSearch();
            return;
        }
        if (e.key === 'Escape') {
            sidebarSearchInput.value = '';
            if (getActiveTab()) getActiveTab().sidebarSearchText = '';
            scheduleTabsSave();
            sidebarSearchClear.classList.add('hidden');
            endSidebarSearchView();
        }
    });

    sidebarSearchClear.addEventListener('click', function() {
        sidebarSearchInput.value = '';
        if (getActiveTab()) getActiveTab().sidebarSearchText = '';
        scheduleTabsSave();
        sidebarSearchClear.classList.add('hidden');
        endSidebarSearchView();
        sidebarSearchInput.focus();
    });

    // ── Optional semantic (meaning-based) search ──
    // Ticking the box runs nothing by itself; unticking returns to live
    // keyword search, so the typed query is searched again right away
    // (keyword search costs nothing). Semantic runs only via Enter or the
    // magnifier icon -- see performSidebarSearch().
    if (chkSearchSemantic) {
        chkSearchSemantic.addEventListener('change', function() {
            syncSemanticSearchUI();
            var q = sidebarSearchInput.value.trim();
            if (!isSemanticSearchActive() && q.length >= 2) performSidebarSearch(q);
        });
        fetch('/api/search/semantic_status')
            .then(function(res) { return res.ok ? res.json() : null; })
            .then(function(s) {
                if (!s || s.available) return;
                chkSearchSemantic.checked = false;
                chkSearchSemantic.disabled = true;
                lblSearchSemantic.classList.add('is-disabled');
                lblSearchSemantic.title = semanticUnavailableMessage(s.reason);
                syncSemanticSearchUI();
            })
            .catch(function() { /* status check is best-effort; the box stays usable */ });
    }
    if (btnSearchSemanticGo) {
        btnSearchSemanticGo.addEventListener('click', function() {
            runSemanticSearch();
            sidebarSearchInput.focus();
        });
    }
}

// Toggles between the two search modes (see the `searchMode` state comment
// at the top of this file). One click on بحث reveals the scope options and
// switches to scoped page-content search; another click hides them again
// and reverts to the title/heading quick-jump index.
function toggleContentSearchMode() {
    searchMode = (searchMode === 'nav') ? 'content' : 'nav';

    var contentModeOn = (searchMode === 'content');
    sidebarSearchScope.classList.toggle('hidden', !contentModeOn);
    btnSearchToggle.classList.toggle('active-toggle', contentModeOn);
    sidebarSearchInput.placeholder = contentModeOn
        ? 'بحث في نصوص الصفحات... (ضع العبارة بين "" للمطابقة التامة)'
        : 'بحث في عناوين الكتب والفهارس...';

    syncSemanticSearchUI();

    // With semantic search active nothing runs on its own, so show the plain
    // book tree until Enter / the icon is used (rather than leaving the
    // previous mode's results on screen).
    var q = sidebarSearchInput.value.trim();
    if (q.length >= 2 && !isSemanticSearchActive()) {
        performSidebarSearch(q);
    } else {
        hideSearchResultsPanel();
    }
}

function showSearchResultsPanel() {
    sidebarSearchResults.classList.remove('hidden');
    bookTree.classList.add('hidden');
}

function hideSearchResultsPanel() {
    sidebarSearchResults.classList.add('hidden');
    bookTree.classList.remove('hidden');
}

// ── Sidebar search: tree sync after a result was opened ──
// Opening a result leaves the (hidden) tree showing the old book's TOC.
// noteSidebarSearchOpen records the click (ad-hoc, non-persisted property on
// the tab) and closes the previously open TOC right away; when the search
// is cleared, endSidebarSearchView shows the tree and syncs it to the
// reader. With no click recorded it is exactly hideSearchResultsPanel().
function noteSidebarSearchOpen(bookId, slideNumber, prevActiveNode) {
    var tab = getActiveTab();
    if (!tab || tab.focusState || tocFilterShowingResults) return;
    var rec = tab._sbSearchOpen;
    if (!rec) {
        rec = tab._sbSearchOpen = { prevBookId: prevActiveNode ? prevActiveNode.dataset.bookId : null };
    }
    rec.bookId = bookId;
    rec.slide = slideNumber;
    if (rec.prevBookId != null && String(rec.prevBookId) !== String(bookId)) {
        var prevNode = bookTree.querySelector('.tree-node[data-book-id="' + rec.prevBookId + '"]');
        if (prevNode) {
            var pc = prevNode.querySelector(':scope > .tree-children');
            var pa = prevNode.querySelector('.tree-arrow');
            if (pc) pc.classList.remove('open');
            if (pa) pa.classList.remove('expanded');
        }
    }
}

function endSidebarSearchView() {
    hideSearchResultsPanel();
    var tab = getActiveTab();
    var rec = tab ? tab._sbSearchOpen : null;
    if (!rec) return;
    tab._sbSearchOpen = null;
    if (tab.focusState || tocFilterShowingResults || !currentBookId) return;

    var bookId = currentBookId;
    var node = bookTree.querySelector('.tree-node[data-book-id="' + bookId + '"]');
    if (!node) return;
    bookTree.querySelectorAll('.tree-node.active').forEach(function(n) { n.classList.remove('active'); });
    node.classList.add('active');
    revealBookGroupIfCollapsed(node);
    var gen = treeGen(bookTree);
    var isStale = function() { return treeGen(bookTree) !== gen || tab !== getActiveTab(); };
    var slide = (String(rec.bookId) === String(bookId) && rec.slide != null) ? rec.slide : undefined;
    revealTOCHeadingForSlide(bookId, slide, bookTree, null, isStale).then(function() {
        if (isStale()) return;
        if (!node.querySelector('.tree-heading.active-heading')) scrollElInPane(bookTree, node.querySelector(':scope > .tree-toggle') || node, 'center');
    });
}

// ── Optional semantic (meaning-based) search ──
// Active only in page-text mode with the "دلالي" box ticked. It is a
// separate search, never blended into keyword results, and it spends one
// embedding API call per run -- so it never fires on its own (typing, scope
// changes, tab switches...): only through runSemanticSearch().
function isSemanticSearchActive() {
    return searchMode === 'content' && !!chkSearchSemantic &&
        chkSearchSemantic.checked && !chkSearchSemantic.disabled;
}

// The magnifier icon exists only while semantic search is active.
function syncSemanticSearchUI() {
    if (btnSearchSemanticGo) btnSearchSemanticGo.classList.toggle('hidden', !isSemanticSearchActive());
}

function runSemanticSearch() {
    var q = sidebarSearchInput.value.trim();
    if (q.length < 2) return;
    performSidebarSearch(q, { explicit: true });
}

function semanticUnavailableMessage(reason) {
    switch (reason) {
        case 'disabled_in_config': return 'البحث الدلالي معطّل في config.ini';
        case 'sqlite_vec_missing': return 'البحث الدلالي يتطلب تثبيت مكتبة sqlite-vec';
        case 'no_embedding_provider': return 'لا يوجد مفتاح API مضبوط للتمثيلات الدلالية';
        case 'embedding_failed': return 'تعذّر إنشاء تمثيل دلالي للاستعلام (تحقق من مفتاح API أو الحصة)';
        case 'vec_table_unavailable': return 'جدول التمثيلات (vec_embeddings) غير جاهز بعد — شغّل التمثيلات أولًا';
        case 'no_embedding_key': return 'لا يوجد مفتاح API مضبوط للتمثيلات الدلالية';
        case 'no_embeddings_yet': return 'لم تُنشأ تمثيلات الصفحات الممسوحة بعد';
        case 'vec_query_failed': return 'تعذّر الاستعلام في فهرس التمثيلات';
        case 'dim_mismatch': return 'أبعاد تمثيل الاستعلام لا تطابق الفهرس';
        case 'ocr_unavailable': return 'قاعدة المستندات الممسوحة غير متاحة';
        default: return 'البحث الدلالي غير متاح حاليًا';
    }
}

// Incremented per search so a slower, outdated response (e.g. a keyword
// search still in flight when a semantic one is started) can't overwrite
// newer results.
var sidebarSearchSeq = 0;

function performSidebarSearch(query, opts) {
    var semantic = isSemanticSearchActive();
    // Semantic search runs only when asked for explicitly (Enter / icon).
    if (semantic && !(opts && opts.explicit)) return;
    var mySeq = ++sidebarSearchSeq;

    sidebarSearchResults.innerHTML = '<div class="loading-msg" style="padding:16px">جارٍ البحث...</div>';
    showSearchResultsPanel();

    var requestBody = { query: query, book_id: currentBookId, scope: searchScope, mode: searchMode };
    if (semantic) requestBody.semantic = true;

    // كل الأجزاء: expand the single current book into every book_id that
    // shares its folder — computed client-side from the already-loaded
    // `books` array, no extra endpoint needed.
    if (searchScope === 'current' && chkSearchAllVolumes.checked && currentBookId) {
        var volumeGroup = groupBooksByVolume(books).find(function(g) {
            return g.isGroup && g.books.some(function(b) { return b.id === currentBookId; });
        });
        if (volumeGroup) {
            requestBody.book_ids = volumeGroup.books.map(function(b) { return b.id; });
        }
    }

    fetch('/api/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody)
    })
    .then(function(res) {
        if (!res.ok) throw new Error('Search failed: ' + res.status);
        return res.json();
    })
    .then(function(data) {
        // Bail out if the input has since changed (a newer debounced
        // search will render its own results) to avoid flicker.
        if (sidebarSearchInput.value.trim() !== query) return;
        if (mySeq !== sidebarSearchSeq) return;
        // A semantic search that could not run (no key, quota, no vec table...)
        // says why, instead of showing a misleading "no results".
        if (data && data.semantic && data.semantic.requested && !data.semantic.used) {
            sidebarSearchResults.innerHTML = '<div class="error-msg" style="padding:12px">' +
                escapeHtml(semanticUnavailableMessage(data.semantic.reason)) + '</div>';
            return;
        }
        renderSidebarSearchResults(data, query);
    })
    .catch(function(err) {
        console.error('Search error:', err);
        sidebarSearchResults.innerHTML = '<div class="error-msg" style="padding:12px">خطأ في البحث: ' + escapeHtml(err.message) + '</div>';
    });
}

// Results are fetched from /api/search all at once (server-side LIMIT is
// now either an operator-configured cap or unlimited — see
// SEARCH_RESULT_LIMIT in app.py), but rendered client-side in batches so
// a large result set doesn't get dumped into the DOM in one go. Each
// "تحميل المزيد" click reveals the next batch from the already-fetched
// `results` array — no extra network request.
var SEARCH_RESULTS_BATCH_SIZE = 30;

// Source badges (federated results only: the server tags each result with `source`).
// Self-injected so no stylesheet change is needed; neutral tints work in light and dark themes.
function ensureSearchBadgeStyle() {
    if (document.getElementById('search-badge-style')) return;
    var st = document.createElement('style');
    st.id = 'search-badge-style';
    st.textContent = '.result-badge{display:inline-block;font-size:.78em;line-height:1.5;padding:0 .5em;' +
        'margin-inline-end:.5em;border-radius:4px;vertical-align:middle;background:rgba(128,128,128,.2)}' +
        '.result-badge-ocr{background:rgba(30,110,200,.22)}';
    document.head.appendChild(st);
}

function searchBadgeHtml(r) {
    if (r.source === 'ocr') return '<span class="result-badge result-badge-ocr">مصوَّر</span>';
    if (r.source === 'library') return '<span class="result-badge result-badge-lib">المكتبة</span>';
    return '';
}

function buildSearchResultItemHtml(r, idx) {
    if (r.type === 'book') {
        return '<div class="search-result-item book-result" data-idx="' + idx + '" data-result-type="book" data-book-id="' + r.book_id + '">' +
            '<div class="result-title">📖 ' + escapeHtml(r.book_title) + '</div>' +
            '<div class="result-meta">فتح الكتاب</div></div>';
    }
    if (r.type === 'ocr_page') {
        // Printed page and PDF page are two different numbers; both are shown, never merged.
        var pg = ocrPageLabel(r.printed_page, false, r.pdf_page, null);
        var trail = (r.path && r.path.length ? ' — ' + escapeHtml(r.path.join(' › ')) : '') +
            (r.pdf_missing ? ' — الملف غير مرتبط' : '');
        return '<div class="search-result-item" data-idx="' + idx + '" data-result-type="ocr_page" data-book-id="' + r.book_id +
            '" data-pdf-page="' + r.pdf_page + '">' +
            '<div class="result-title">' + searchBadgeHtml(r) + escapeHtml(ocrDocLabel({ title: r.book_title || '', volume: r.volume || '' })) + '</div>' +
            '<div class="result-meta">' + escapeHtml(pg) + trail + '</div>' +
            '<div class="result-snippet">' + r.snippet_html + '</div></div>';
    }
    var metaLine = r.is_heading_match
        ? ('📑 ' + (r.heading ? escapeHtml(r.heading) : 'عنوان'))
        : ('صفحة ' + r.slide_number);
    return '<div class="search-result-item" data-idx="' + idx + '" data-result-type="slide" data-book-id="' + r.book_id +
        '" data-slide-number="' + r.slide_number + '">' +
        '<div class="result-title">' + searchBadgeHtml(r) + escapeHtml(r.book_title) + '</div>' +
        '<div class="result-meta">' + metaLine + '</div>' +
        '<div class="result-snippet">' + r.snippet_html + '</div></div>';
}

// ctx = { results, ocrQuery }: the rendered list (a scanned hit is read from it) and the query to highlight
// with on the scanned page (null for semantic search: no query words, so nothing to highlight).
function attachSearchResultItemHandlers(container, words, ctx) {
    container.querySelectorAll('.search-result-item').forEach(function(item) {
        if (item.dataset.handlerAttached) return;
        item.dataset.handlerAttached = '1';
        attachOpenTrigger(item, function(e) {
            var bookId = parseInt(item.dataset.bookId, 10);
            var wantsNewTab = isNewTabClick(e);
            if (item.dataset.resultType === 'ocr_page') {
                // A scanned page: open the PDF at that PDF page (the scanned reader draws the highlight boxes
                // from the query). Scanned tabs own no tree selection, so noteSidebarSearchOpen does not apply.
                var hit = ctx && ctx.results ? ctx.results[parseInt(item.dataset.idx, 10)] : null;
                var doc = null;
                for (var i = 0; i < ocrDocs.length; i++) { if (ocrDocs[i].id === bookId) { doc = ocrDocs[i]; break; } }
                if (!doc && hit) {
                    doc = { id: bookId, db_id: hit.db_book_id, title: hit.book_title, author: hit.author, volume: hit.volume,
                            kind: 'book', pdf_missing: !!hit.pdf_missing };
                }
                if (doc) ocrOpenDocument(doc, { pdf_page: parseInt(item.dataset.pdfPage, 10), query: ctx ? ctx.ocrQuery : null }, e);
                return;
            }
            var prevActiveNode = wantsNewTab ? null : bookTree.querySelector('.tree-node.active');
            var openedSlide = null;
            if (item.dataset.resultType === 'book') {
                openBook(bookId, null, { newTab: wantsNewTab });
            } else {
                var slideNumber = parseInt(item.dataset.slideNumber, 10);
                openedSlide = slideNumber;
                openBook(bookId, { type: 'slide', value: slideNumber, words: words }, { newTab: wantsNewTab });
            }
            if (!wantsNewTab) noteSidebarSearchOpen(bookId, openedSlide, prevActiveNode);
            // The results panel is deliberately left exactly as-is here —
            // not cleared or hidden — so the user can come back and open a
            // different result afterwards without searching again.
        });
    });
}

function renderSidebarSearchResults(data, query) {
    var results = (data && data.results) || [];
    var words = (data && data.match_words) || [];
    var isSemantic = !!(data && data.semantic && data.semantic.requested);
    var ctx = { results: results, ocrQuery: isSemantic ? null : query };
    if (data && data.federated) ensureSearchBadgeStyle();

    // One side of a federated search could not answer: say so, the other side's results are still shown.
    var notesHtml = '';
    if (data && data.federated && data.sides) {
        ['library', 'ocr'].forEach(function(k) {
            var sd = data.sides[k];
            if (sd && sd.reason && sd.reason !== 'not_in_scope') {
                notesHtml += '<div class="search-side-note" style="padding:4px 12px;opacity:.75;font-size:.85em">' +
                    (k === 'ocr' ? 'المستندات الممسوحة' : 'المكتبة') + ': ' + escapeHtml(semanticUnavailableMessage(sd.reason)) + '</div>';
            }
        });
    }

    var summaryHtml = '<div class="search-results-summary"><span>' +
        (results.length ? (results.length + ' نتيجة لـ «' + escapeHtml(query) + '»') : ('لا توجد نتائج لـ «' + escapeHtml(query) + '»')) +
        '</span><button class="search-back-btn" id="search-back-to-tree" type="button">← فهرس الكتب</button></div>';

    sidebarSearchResults.innerHTML =
        summaryHtml + notesHtml +
        '<div id="search-results-list"></div>' +
        '<button type="button" id="search-load-more-btn" class="search-load-more-btn hidden">تحميل المزيد</button>';

    var listEl = document.getElementById('search-results-list');
    var loadMoreBtn = document.getElementById('search-load-more-btn');
    var renderedCount = 0;

    function renderNextBatch() {
        var nextSlice = results.slice(renderedCount, renderedCount + SEARCH_RESULTS_BATCH_SIZE);
        var batchHtml = nextSlice.map(function(r, i) {
            return buildSearchResultItemHtml(r, renderedCount + i);
        }).join('');
        listEl.insertAdjacentHTML('beforeend', batchHtml);
        attachSearchResultItemHandlers(listEl, words, ctx);
        renderedCount += nextSlice.length;
        loadMoreBtn.classList.toggle('hidden', renderedCount >= results.length);
    }

    renderNextBatch();
    loadMoreBtn.addEventListener('click', renderNextBatch);

    var backBtn = document.getElementById('search-back-to-tree');
    if (backBtn) {
        backBtn.addEventListener('click', function() {
            sidebarSearchInput.value = '';
            sidebarSearchClear.classList.add('hidden');
            endSidebarSearchView();
        });
    }
}

// ── Instant TOC Filter ──
// A lightweight, purely client-side complement to the server-side search
// above: it filters whichever .tree-node/.tree-heading elements are
// *already rendered in the DOM* right now via simple show/hide, with no
// network call at all. Because headings are only rendered once a book is
// expanded, this can only filter within books you've already opened —
// that's the deliberate, simpler scope asked for here (as opposed to the
// server-side search box, which finds matches anywhere in the library
// regardless of what's currently expanded).
// True while the filter has text AND is actually showing matches (a filter
// with no matches shows the plain tree, so it is not "showing results").
var tocFilterShowingResults = false;

// A result was opened while the filter shows results. The filtered tree is
// left alone; instead the frozen pre-filter snapshot (also what gets saved
// to the server while the filter has text) is updated in place, using only
// its existing keys, so Clear -- or a reload -- lands on: the snapshot plus
// the opened book revealed (group + TOC open, highlighted), with the
// previously open TOC closed. tab._tocFilterReveal (non-persisted) only
// tells Clear to scroll the revealed book into view.
function noteTocFilterOpen(bookId, headingId, slideNumber, node) {
    var tab = getActiveTab();
    var snap = tab ? tab.tocPreFilterTreeState : null;
    if (!tab || !snap || !node) return;
    var id = String(bookId);
    if (snap.activeBookId && String(snap.activeBookId) !== id) {
        snap.expandedBookIds = snap.expandedBookIds.filter(function(x) { return String(x) !== String(snap.activeBookId); });
    }
    if (snap.expandedBookIds.indexOf(id) === -1) snap.expandedBookIds.push(id);
    var g = node.closest('.volume-group');
    var titleEl = g && g.querySelector('.volume-group-title');
    if (titleEl && snap.expandedGroupLabels.indexOf(titleEl.textContent) === -1) {
        snap.expandedGroupLabels.push(titleEl.textContent);
    }
    snap.activeBookId = id;
    snap.activeHeadingId = headingId != null ? headingId : null;
    snap.activeHeadingSlide = slideNumber != null ? slideNumber : null;
    tab._tocFilterReveal = { bookId: id };
}

function setupTOCSearch() {
    if (!tocSearchInput || !tocSearchClear) return;

    var tocSearchTimeout;

    tocSearchInput.addEventListener('input', function() {
        var tab = getActiveTab();
        if (tab) {
            if (!tab.tocFilterText) {
                // Filter just starting from empty -- freeze the tab's
                // real (unfiltered) tree now, before this keystroke's
                // filtering has a chance to force anything open/hidden,
                // so Clear has an honest state to restore.
                tab.tocPreFilterTreeState = captureTreeState(bookTree);
            }
            tab.tocFilterText = tocSearchInput.value;
        }
        scheduleTabsSave();
        clearTimeout(tocSearchTimeout);
        tocSearchTimeout = setTimeout(filterTOCBySearch, 300);
        tocSearchClear.classList.toggle('hidden', tocSearchInput.value === '');
    });

    tocSearchClear.addEventListener('click', function() {
        tocSearchInput.value = '';
        if (getActiveTab()) getActiveTab().tocFilterText = '';
        scheduleTabsSave();
        filterTOCBySearch();
        tocSearchClear.classList.add('hidden');
        tocSearchInput.focus();
    });

    tocSearchInput.addEventListener('keydown', function(e) {
        if (e.key === 'Escape') {
            tocSearchInput.value = '';
            if (getActiveTab()) getActiveTab().tocFilterText = '';
            scheduleTabsSave();
            filterTOCBySearch();
            tocSearchClear.classList.add('hidden');
        }
    });
}

// Clearing the filter (empty query) restores the tab's pre-filter tree --
// the exact expansions and scroll position it had before typing started
// (see tocPreFilterTreeState's own comment in tabs.js) -- rather than just
// unhiding every node where the filter happened to leave it. Falls back to
// the old plain-unhide behavior only if no snapshot exists (e.g. a filter
// left over from before this tab ever had one).
function restoreTOCFromPreFilterSnapshot() {
    var tab = getActiveTab();
    var snapshot = tab ? tab.tocPreFilterTreeState : null;

    // The filter sets inline display styles directly; neither
    // resetTreeToFresh nor restoreTreeState touch those, so clear them
    // first regardless of whether a snapshot exists to restore on top.
    bookTree.querySelectorAll('.tree-node, .tree-heading, .volume-group').forEach(function(node) {
        node.style.display = '';
    });

    var reveal = tab ? tab._tocFilterReveal : null;
    if (tab) tab._tocFilterReveal = null;
    if (snapshot) {
        resetTreeToFresh(bookTree);
        var gen = treeGen(bookTree);
        var restored = restoreTreeState(bookTree, snapshot, { exactScroll: true });
        if (reveal) {
            restored.then(function() {
                if (treeGen(bookTree) !== gen) return;
                var n = bookTree.querySelector('.tree-node[data-book-id="' + reveal.bookId + '"]');
                if (n && !n.querySelector('.tree-heading.active-heading')) scrollElInPane(bookTree, n.querySelector(':scope > .tree-toggle') || n, 'center');
            });
        }
    }
    if (tab) tab.tocPreFilterTreeState = null;
}

function filterTOCBySearch() {
    var query = AD.norm(tocSearchInput.value.trim());
    if (!query) {
        tocFilterShowingResults = false;
        restoreTOCFromPreFilterSnapshot();
        return;
    }

    var hasMatches = false;
    var allNodes = bookTree.querySelectorAll('.tree-node, .tree-heading');
    // Tracks, per volume-group element, whether any of its own book nodes
    // matched — a group's header/title text is never itself checked, only
    // whether it contains at least one matching child.
    var groupHasMatch = new Map();

    allNodes.forEach(function(node) {
        var text = AD.norm(node.textContent);
        var matches = text.includes(query);

        if (!matches) {
            // Author isn't shown in the tree line itself, so fall back to
            // looking it up via the nearest ancestor book node's bookId
            // (headings don't carry their own bookId, only their parent
            // book node does — same lookup .closest('.tree-node') already
            // does below for expanding parents).
            var bookNode = node.classList.contains('tree-node') ? node : node.closest('.tree-node');
            var bookId = bookNode ? parseInt(bookNode.dataset.bookId, 10) : NaN;
            if (!isNaN(bookId)) {
                var book = books.find(function(b) { return b.id === bookId; });
                if (book && book.author && AD.norm(book.author).includes(query)) {
                    matches = true;
                }
            }
        }

        if (matches) {
            node.style.display = '';
            var parentNode = node.closest('.tree-node');
            if (parentNode) {
                parentNode.style.display = '';
                var children = parentNode.querySelector('.tree-children');
                if (children) {
                    children.classList.add('open');
                    var toggle = parentNode.querySelector('.tree-arrow');
                    if (toggle) toggle.classList.add('expanded');
                }
                var groupAncestor = parentNode.closest('.volume-group');
                if (groupAncestor) {
                    groupHasMatch.set(groupAncestor, true);
                    revealBookGroupIfCollapsed(parentNode);
                }
            }
            hasMatches = true;
        } else {
            node.style.display = 'none';
        }
    });

    // A group with no matching child anywhere inside it stays hidden
    // entirely, exactly like any other non-matching standalone book —
    // otherwise its header/folder name would linger over an empty list.
    bookTree.querySelectorAll('.volume-group').forEach(function(g) {
        g.style.display = groupHasMatch.get(g) ? '' : 'none';
    });

    tocFilterShowingResults = hasMatches;

    if (!hasMatches) {
        allNodes.forEach(function(node) {
            node.style.display = '';
        });
        bookTree.querySelectorAll('.volume-group').forEach(function(g) {
            g.style.display = '';
        });
    }
}

// ── AI Chat ──
function toggleAI(show) {
    var wasHidden = aiPanel.classList.contains('hidden');
    aiPanel.classList.toggle('hidden', !show);
    setTopBtnOn('btn-ai-toggle', !!show);
    // Load saved history only on the actual open transition (hidden ->
    // visible) — not on every click of the AI button, and never on page
    // load, per spec.
    if (show && wasHidden) {
        loadAskHistory();
    }
}

// Renders the book checkbox list inside the Ask scope picker, reusing the
// already-loaded `books` array (no extra fetch) and filtering by title
// against whatever's typed in the ai-scope-filter input.
// Shared by renderAiScopeBookList and the "select all" button, so both
// always agree on exactly which books count as "currently filtered".
function getAiScopeFilteredBooks() {
    var filterText = AD.norm(aiScopeFilter.value.trim());
    return books.filter(function(b) {
        if (!filterText) return true;
        var titleMatch = AD.norm(b.title || '').includes(filterText);
        var authorMatch = AD.norm(b.author || '').includes(filterText);
        return titleMatch || authorMatch;
    });
}

// Scanned documents for the scope picker, split like the OCR panel: articles / books. Filtered by the same
// title/author box as the library books (the OCR panel's own filter box is separate and not used here).
function getAiScopeFilteredOcrDocs() {
    var filterText = AD.norm(aiScopeFilter.value.trim());
    var out = { articles: [], books: [] };
    ocrDocs.forEach(function(d) {
        if (filterText && !AD.norm((d.title || '') + ' ' + (d.author || '') + ' ' + (d.volume || '')).includes(filterText)) return;
        (d.kind === 'article' ? out.articles : out.books).push(d);
    });
    return out;
}

function aiScopeIsOcrId(id) {
    return ocrIdBase != null && id > ocrIdBase;
}

// Loads (or refreshes) the scanned-document list, then redraws the picker if it is still open. A scanned
// document that no longer exists is dropped from the selection, but only once the list is known to be good.
function aiScopeRefreshOcrDocs() {
    var p = ocrLoaded ? ocrCheckForChanges() : loadOcrLibrary(true);
    Promise.resolve(p).then(function() {
        if (ocrLoaded && !ocrUnavailable) {
            var live = {};
            ocrDocs.forEach(function(d) { live[d.id] = true; });
            var kept = aiScopeBookIds.filter(function(id) { return !aiScopeIsOcrId(id) || live[id]; });
            if (kept.length !== aiScopeBookIds.length) {
                aiScopeBookIds = kept;
                updateAiScopeLabel();
            }
        }
        if (!aiScopePanel.classList.contains('hidden')) renderAiScopeBookList();
    });
}

var aiScopeOcrOpen = {};   // 'article' | 'book' -> expanded? (undefined = open only when something in it is selected)

// One collapsible group of scanned documents (المقالات الممسوحة / الكتب الممسوحة): a header checkbox selects the
// whole group, each document keeps its own checkbox. A filter force-expands what it matches.
function renderAiScopeOcrSection(title, kind, docs) {
    if (!docs.length) return;
    var ids = docs.map(function(d) { return d.id; });
    function someSelected() { return ids.some(function(id) { return aiScopeBookIds.indexOf(id) !== -1; }); }
    var filtering = !!aiScopeFilter.value.trim();
    var open = filtering || (aiScopeOcrOpen[kind] !== undefined ? aiScopeOcrOpen[kind] : someSelected());

    var wrapper = document.createElement('div');
    wrapper.className = 'ai-scope-group ai-scope-ocr-section';

    var header = document.createElement('label');
    header.className = 'ai-scope-group-header';

    var arrow = document.createElement('span');
    arrow.className = 'ai-scope-ocr-arrow';
    arrow.textContent = open ? '▾' : '▸';

    var groupCheckbox = document.createElement('input');
    groupCheckbox.type = 'checkbox';
    groupCheckbox.checked = ids.every(function(id) { return aiScopeBookIds.indexOf(id) !== -1; });

    var groupTitle = document.createElement('span');
    groupTitle.className = 'ai-scope-group-title';
    groupTitle.textContent = title + ' (' + docs.length + ')';

    header.appendChild(arrow);
    header.appendChild(groupCheckbox);
    header.appendChild(groupTitle);
    wrapper.appendChild(header);

    var children = document.createElement('div');
    children.className = 'ai-scope-ocr-children';
    children.style.display = open ? '' : 'none';
    wrapper.appendChild(children);

    var childCheckboxes = docs.map(function(d) {
        return renderAiScopeBookRow({ id: d.id, title: ocrDocLabel(d) }, true, children);
    });

    function syncGroupState() {
        groupCheckbox.checked = ids.every(function(id) { return aiScopeBookIds.indexOf(id) !== -1; });
    }
    childCheckboxes.forEach(function(cb) { cb._syncGroupState = syncGroupState; });

    // The arrow only expands/collapses: it must not toggle the header's checkbox (the header is a <label>).
    arrow.addEventListener('click', function(e) {
        e.preventDefault();
        e.stopPropagation();
        var nowOpen = children.style.display === 'none';
        children.style.display = nowOpen ? '' : 'none';
        arrow.textContent = nowOpen ? '▾' : '▸';
        aiScopeOcrOpen[kind] = nowOpen;
    });
    groupCheckbox.addEventListener('click', function(e) { e.stopPropagation(); });
    groupCheckbox.addEventListener('change', function() {
        docs.forEach(function(d) {
            if (groupCheckbox.checked) {
                if (aiScopeBookIds.indexOf(d.id) === -1) aiScopeBookIds.push(d.id);
            } else {
                aiScopeBookIds = aiScopeBookIds.filter(function(id) { return id !== d.id; });
            }
        });
        childCheckboxes.forEach(function(cb) { cb.checked = groupCheckbox.checked; });
        updateAiScopeLabel();
    });

    aiScopeBookList.appendChild(wrapper);
}

function renderAiScopeBookList() {
    aiScopeBookList.innerHTML = '';

    var filtered = getAiScopeFilteredBooks();
    var filteredOcr = getAiScopeFilteredOcrDocs();

    if (filtered.length === 0 && filteredOcr.articles.length === 0 && filteredOcr.books.length === 0) {
        aiScopeBookList.innerHTML = '<div class="ai-scope-empty">لا توجد نتائج</div>';
        return;
    }

    // Scanned documents first (a short list), so they are not buried under hundreds of library books.
    renderAiScopeOcrSection('المقالات الممسوحة', 'article', filteredOcr.articles);
    renderAiScopeOcrSection('الكتب الممسوحة', 'book', filteredOcr.books);

    groupBooksByVolume(filtered).forEach(function(g) {
        if (g.isGroup) {
            renderAiScopeBookGroup(g.books);
        } else {
            renderAiScopeBookRow(g.books[0], false, aiScopeBookList);
        }
    });
}

// One checkbox row — shared by plain (ungrouped) books and each volume
// inside a group (indented when `indented` is true).
function renderAiScopeBookRow(b, indented, container) {
    var row = document.createElement('label');
    row.className = 'ai-scope-book-row' + (indented ? ' ai-scope-book-row-indented' : '');

    var checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.value = b.id;
    checkbox.checked = aiScopeBookIds.indexOf(b.id) !== -1;
    checkbox.addEventListener('change', function() {
        if (checkbox.checked) {
            if (aiScopeBookIds.indexOf(b.id) === -1) aiScopeBookIds.push(b.id);
        } else {
            aiScopeBookIds = aiScopeBookIds.filter(function(id) { return id !== b.id; });
        }
        if (checkbox._syncGroupState) checkbox._syncGroupState();
        updateAiScopeLabel();
    });

    var span = document.createElement('span');
    span.textContent = b.title;

    row.appendChild(checkbox);
    row.appendChild(span);
    container.appendChild(row);
    return checkbox;
}

// A multi-volume book's group header: one checkbox that selects/
// deselects every volume in the group at once, plus each volume's own
// checkbox underneath (still individually toggleable, unchanged).
function renderAiScopeBookGroup(groupBooks) {
    var wrapper = document.createElement('div');
    wrapper.className = 'ai-scope-group';

    var header = document.createElement('label');
    header.className = 'ai-scope-group-header';

    var groupCheckbox = document.createElement('input');
    groupCheckbox.type = 'checkbox';
    var groupIds = groupBooks.map(function(b) { return b.id; });
    groupCheckbox.checked = groupIds.every(function(id) { return aiScopeBookIds.indexOf(id) !== -1; });

    var groupTitle = document.createElement('span');
    groupTitle.className = 'ai-scope-group-title';
    groupTitle.textContent = groupBooks[0].folder || groupBooks[0].title;

    header.appendChild(groupCheckbox);
    header.appendChild(groupTitle);
    wrapper.appendChild(header);

    var childCheckboxes = groupBooks.map(function(b) {
        return renderAiScopeBookRow(b, true, wrapper);
    });

    function syncGroupState() {
        groupCheckbox.checked = groupIds.every(function(id) { return aiScopeBookIds.indexOf(id) !== -1; });
    }
    childCheckboxes.forEach(function(cb) { cb._syncGroupState = syncGroupState; });

    groupCheckbox.addEventListener('click', function(e) {
        e.stopPropagation();
    });
    groupCheckbox.addEventListener('change', function() {
        groupBooks.forEach(function(b) {
            if (groupCheckbox.checked) {
                if (aiScopeBookIds.indexOf(b.id) === -1) aiScopeBookIds.push(b.id);
            } else {
                aiScopeBookIds = aiScopeBookIds.filter(function(id) { return id !== b.id; });
            }
        });
        childCheckboxes.forEach(function(cb) { cb.checked = groupCheckbox.checked; });
        updateAiScopeLabel();
    });

    aiScopeBookList.appendChild(wrapper);
}

// Keeps the picker button's label reflecting the current selection, so the
// user can see at a glance whether Ask is scoped or library-wide.
function updateAiScopeLabel() {
    if (aiScopeBookIds.length === 0) {
        aiScopeLabel.textContent = '📚 نطاق البحث: كل المكتبة';
    } else if (aiScopeBookIds.length === 1) {
        var id = aiScopeBookIds[0];
        var b = books.find(function(x) { return x.id === id; });
        var d = b ? null : ocrDocs.find(function(x) { return x.id === id; });
        aiScopeLabel.textContent = '📚 نطاق البحث: ' + (b ? b.title : (d ? ocrDocLabel(d) + ' (ممسوح)' : '1 كتاب'));
    } else {
        var scanned = aiScopeBookIds.filter(aiScopeIsOcrId).length;
        aiScopeLabel.textContent = '📚 نطاق البحث: ' + aiScopeBookIds.length + ' كتب محددة' +
            (scanned ? ' (منها ' + scanned + ' ممسوحة)' : '');
    }
}

function sendAIQuestion() {
    var question = aiInput.value.trim();
    if (!question) return;

    // Instant echo of the question while waiting — placeholder only,
    // replaced below once the real block (with buttons) is ready.
    var placeholder = document.createElement('div');
    placeholder.className = 'ai-message user';
    placeholder.textContent = question;
    aiMessages.appendChild(placeholder);
    aiMessages.scrollTop = aiMessages.scrollHeight;
    aiInput.value = '';

    var btn = document.getElementById('btn-send-ai');
    btn.textContent = 'جارٍ التفكير...';
    btn.disabled = true;

    var topKInput = document.getElementById('ai-top-k');
    var topKValue = topKInput && topKInput.value.trim() !== '' ? AD.toWestern(topKInput.value.trim()) : undefined;

    fetch('/api/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            question: question,
            agent: aiAgentSelect ? aiAgentSelect.value : 'gemini',
            answer_mode: aiAnswerModeSelect ? aiAnswerModeSelect.value : 'strict',
            top_k: topKValue,
            book_ids: aiScopeBookIds.length ? aiScopeBookIds : undefined
        })
    })
    .then(function(res) { return res.json(); })
    .then(function(data) {
        placeholder.remove();
        // Render straight from what /api/ask already gave us — this still
        // has the just-computed similarity scores baked into data.sources,
        // since it's the exact same text that was fed to the AI. This is
        // a true first-time surfacing: no DB re-fetch happens here. Once
        // the panel is closed and reopened, this in-memory copy is gone
        // and نسخ المقتطفات on this same block will fall back to the
        // DB re-fetch path (no similarity) like any other saved block.
        renderSavedBlock({
            id: data.history_id || null,
            question: question,
            answer: data.answer,
            citations: data.source_refs || []
        }, data.sources || null, true);
        aiMessages.scrollTop = aiMessages.scrollHeight;
    })
    .catch(function(err) {
        placeholder.remove();
        addAIMessage('حدث خطأ في الاتصال بالمساعد الذكي.', 'bot');
    })
    .finally(function() {
        btn.textContent = 'إرسال';
        btn.disabled = false;
    });
}

// ── Ask history (persisted saved blocks) ──

function loadAskHistory() {
    fetch('/api/ask_history')
        .then(function(res) { return res.json(); })
        .then(function(data) {
            aiMessages.innerHTML = '';
            // The old wrappers this map/set pointed to just got destroyed
            // above — clear both so a stale id from a previous panel
            // session can't linger in the selection or be "removed" from
            // a DOM node that no longer exists.
            aiSelectedBlockIds.clear();
            aiBlockWrappersById = {};
            updateBulkDeleteButtonState();
            var blocks = (data.blocks || []).slice().reverse(); // oldest first, chat-style
            blocks.forEach(function(block) { renderSavedBlock(block); });
            aiMessages.scrollTop = aiMessages.scrollHeight;
        })
        .catch(function() {
            // Silently leave whatever's on screen; history is a nice-to-
            // have, not required for the panel to keep working.
        });
}

function clearAllAskHistory() {
    showAppConfirm('هل تريد حذف كل الأسئلة والأجوبة المحفوظة؟', function() {
        fetch('/api/ask_history', { method: 'DELETE' })
            .then(function() {
                aiMessages.innerHTML = '';
                aiSelectedBlockIds.clear();
                aiBlockWrappersById = {};
                updateBulkDeleteButtonState();
            });
    });
}

// Keeps حذف المحدد's visibility/label/count in sync with
// aiSelectedBlockIds. Hidden entirely (not just disabled) while nothing is
// selected, matching how #ai-scope-panel etc. use .hidden elsewhere in
// this panel rather than a disabled-but-visible state.
function updateBulkDeleteButtonState() {
    var n = aiSelectedBlockIds.size;
    btnAiDeleteSelected.classList.toggle('hidden', n === 0);
    btnAiDeleteSelected.textContent = 'حذف المحدد (' + n + ')';
}

// Shared cleanup for "this saved block no longer exists in the DB" —
// used by both the single-block ❌ مسح handler (buildActionsRow) and the
// bulk-delete success handler below, so the selection Set/wrapper map
// never end up pointing at a deleted or already-removed block either way.
function forgetSavedBlock(blockId) {
    aiSelectedBlockIds.delete(blockId);
    delete aiBlockWrappersById[blockId];
    updateBulkDeleteButtonState();
}

function bulkDeleteSelectedBlocks() {
    var ids = Array.from(aiSelectedBlockIds);
    if (!ids.length) return;
    var msg = ids.length === 1
        ? 'هل تريد حذف السؤال المحدد؟'
        : 'هل تريد حذف الأسئلة المحددة (' + ids.length + ')؟';

    showAppConfirm(msg, function() {
        btnAiDeleteSelected.disabled = true;
        fetch('/api/ask_history/batch_delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ids: ids })
        })
        .then(function(res) { return res.json(); })
        .then(function() {
            ids.forEach(function(id) {
                var wrapper = aiBlockWrappersById[id];
                if (wrapper) wrapper.remove();
                forgetSavedBlock(id);
            });
        })
        .catch(function() {
            showAppAlert('تعذّر حذف الأسئلة المحددة. حاول مرة أخرى.', { isError: true });
        })
        .finally(function() {
            btnAiDeleteSelected.disabled = false;
        });
    });
}

function buildCitationsElements(citations) {
    var toggle = document.createElement('div');
    var sourcesBox = document.createElement('div');
    sourcesBox.className = 'ai-sources-box hidden';
    if (!citations || citations.length === 0) {
        return { toggle: null, box: null };
    }
    toggle.className = 'ai-sources-toggle';
    toggle.textContent = '▸ المصادر (' + citations.length + ')';
    citations.forEach(function(cit, idx) {
        var citation = document.createElement('div');
        citation.className = 'source-citation';
        // `source` was added with scanned documents: older saved blocks have none and are library citations.
        var scanned = cit.source === 'ocr';
        var shownTitle = cit.title || resolveDocInfo(cit.book_id).title || '';
        citation.textContent = (idx + 1) + '. ' + shownTitle + (scanned ? ' (مصوَّر)' : '') + ' - ' + (cit.label || '') +
            (cit.gone ? ' — [الوثيقة محذوفة]' : '');
        // Clickable like the inline citation links (same delegated handler): a scanned page opens in the PDF
        // reader at its PDF page, a library page in the slide overlay.
        if (scanned && !cit.gone && cit.book_id != null && cit.pdf_page != null) {
            citation.className += ' ai-source-clickable';
            citation.setAttribute('data-title', shownTitle);
            citation.setAttribute('data-ai-cite', '');
            citation.setAttribute('data-source', 'ocr');
            citation.setAttribute('data-book-id', cit.book_id);
            citation.setAttribute('data-pdf-page', cit.pdf_page);
        } else if (!scanned && cit.book_id != null && cit.slide_number != null) {
            citation.className += ' ai-source-clickable';
            citation.setAttribute('data-ai-cite', '');
            citation.setAttribute('data-source', 'library');
            citation.setAttribute('data-book-id', cit.book_id);
            citation.setAttribute('data-slide-number', cit.slide_number);
        }
        sourcesBox.appendChild(citation);
    });
    var expanded = false;
    toggle.addEventListener('click', function() {
        expanded = !expanded;
        sourcesBox.classList.toggle('hidden', !expanded);
        toggle.textContent = (expanded ? '▾' : '▸') + ' المصادر (' + citations.length + ')';
    });
    return { toggle: toggle, box: sourcesBox };
}

// Builds the نسخ / نسخ المقتطفات / ❌ مسح action row. مسح asks for
// confirmation (showAppConfirm), same as مسح الكل/حذف المحدد, then always
// deletes the whole block from ask_history.db — never partial/text-level.
// That single action removes `listWrapper` from the main panel AND calls
// `onCleared` (used to also close the modal, if this row is rendered
// inside one) so the effect is identical no matter where مسح was clicked.
function buildActionsRow(block, citations, preloadedSnippets, listWrapper, onCleared) {
    var actions = document.createElement('div');
    actions.className = 'ai-history-actions';

    var copyBtn = document.createElement('button');
    copyBtn.className = 'ai-copy-btn';
    copyBtn.type = 'button';
    copyBtn.title = 'نسخ السؤال والإجابة مع المصادر';
    copyBtn.textContent = '📋 نسخ';
    copyBtn.addEventListener('click', function() {
        var full = 'السؤال: ' + block.question + '\n\n' + block.answer;
        if (citations.length > 0) {
            full += '\n\nالمصادر:\n' + citations.map(function(c, i) {
                return (i + 1) + '. ' + (c.title || '') + (c.source === 'ocr' ? ' (مصوَّر)' : '') + ' - ' + (c.label || '');
            }).join('\n');
        }
        flashCopyButton(copyBtn, '📋 نسخ', navigator.clipboard.writeText(full));
    });
    actions.appendChild(copyBtn);

    if (citations.length > 0) {
        var copySnippetsBtn = document.createElement('button');
        copySnippetsBtn.className = 'ai-copy-btn';
        copySnippetsBtn.type = 'button';
        copySnippetsBtn.title = preloadedSnippets
            ? 'نسخ المقتطفات الكاملة لهذا السؤال'
            : 'استرجاع ونسخ المقتطفات الكاملة لهذا السؤال';
        copySnippetsBtn.textContent = '📄 نسخ المقتطفات';
        copySnippetsBtn.addEventListener('click', function() {
            if (preloadedSnippets) {
                var text = preloadedSnippets.join('\n\n---\n\n');
                flashCopyButton(copySnippetsBtn, '📄 نسخ المقتطفات', navigator.clipboard.writeText(text));
                return;
            }
            copySnippetsBtn.textContent = '... جارٍ الاسترجاع';
            copySnippetsBtn.disabled = true;
            fetch('/api/passages', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ citations: citations })
            })
            .then(function(res) { return res.json(); })
            .then(function(data) {
                var text = (data.passages || []).join('\n\n---\n\n');
                copySnippetsBtn.disabled = false;
                flashCopyButton(copySnippetsBtn, '📄 نسخ المقتطفات', navigator.clipboard.writeText(text));
            })
            .catch(function() {
                copySnippetsBtn.disabled = false;
                copySnippetsBtn.textContent = '⚠ فشل الاسترجاع';
                setTimeout(function() { copySnippetsBtn.textContent = '📄 نسخ المقتطفات'; }, 1500);
            });
        });
        actions.appendChild(copySnippetsBtn);
    }

    var clearBtn = document.createElement('button');
    clearBtn.className = 'ai-copy-btn ai-clear-block-btn';
    clearBtn.type = 'button';
    clearBtn.title = 'مسح هذا السؤال والإجابة';
    clearBtn.textContent = '❌ مسح';
    if (!block.id) {
        clearBtn.disabled = true;
        clearBtn.title = 'لم يُحفظ هذا السؤال، لا يمكن مسحه';
    } else {
        clearBtn.addEventListener('click', function() {
            showAppConfirm('هل تريد حذف هذا السؤال والإجابة؟', function() {
                fetch('/api/ask_history/' + block.id, { method: 'DELETE' })
                    .then(function() {
                        if (listWrapper) listWrapper.remove();
                        forgetSavedBlock(block.id);
                        if (onCleared) onCleared();
                    });
            });
        });
    }
    actions.appendChild(clearBtn);

    return actions;
}

// Modal reading view for one block — same content and same live buttons
// (نسخ / نسخ المقتطفات / ❌ مسح) as the collapsed list item, just with
// room to read comfortably. مسح here deletes the same block from the
// list behind it and closes the modal, exactly as if مسح had been
// clicked in the list itself.
// ── Citation-link source overlays ──
// Both containers (pane-side and modal-paired) share this one loader.
// Fetches the target slide plus 2 neighbors each side up front (not the
// whole book — some of these books run hundreds/thousands of pages), then
// lazily fetches 2-3 more slides at a time as the user scrolls near either
// loaded edge, prepending/appending in place. Deliberately NOT reusing
// loadBookContent()/openBook(), which are tied to the single global
// reader/tab state; this is a standalone peek, not real navigation. Both
// the initial load and each lazy-load batch go through the batch range
// endpoint (/api/books/<id>/slides_range, see fetchSlideRange() below) --
// an earlier version used several parallel calls to the single-slide
// endpoint instead, but that per-request overhead (a fresh sqlite
// connection each) turned out to be the actual bottleneck, not the
// indexed slide lookup itself.
var SOURCE_OVERLAY_INITIAL_SPAN = 2; // slides fetched each side of target, up front
var SOURCE_OVERLAY_LAZY_BATCH = 3;   // slides fetched each side, per scroll-triggered load
var SOURCE_OVERLAY_EDGE_TRIGGER_PX = 120; // how close to an edge before loading more

// Fetches [start, end] (inclusive) in one request/one DB connection via
// /api/books/<id>/slides_range, instead of (end - start + 1) parallel
// requests to the single-slide endpoint, each opening its own sqlite
// connection -- see get_slides_range()'s docstring in app.py for why
// that per-request overhead, not the indexed lookup itself, was the
// actual slow part. Returns a book_title-tagged, slide_number-sorted
// array; missing slides (out-of-range, start/end of book) are simply
// absent rather than null-filled.
function fetchSlideRange(bookId, start, end) {
    return fetch('/api/books/' + bookId + '/slides_range?start=' + start + '&end=' + end)
        .then(function(res) { return res.json(); })
        .then(function(data) {
            if (!data || !data.slides) return [];
            return data.slides.map(function(s) {
                return { slide_number: s.slide_number, html: s.html, book_title: s.book_title, book_id: bookId };
            });
        })
        .catch(function() { return []; });
}

function buildSlideEl(data, isTarget) {
    var el = document.createElement('div');
    el.className = 'slide-page ai-source-slide' + (isTarget ? ' ai-source-target-slide' : '');
    el.dataset.slideNumber = data.slide_number;
    el.innerHTML = data.html;
    return el;
}

// scrollHost: the actual overflow-y:auto element (.ai-source-box or
// .ai-source-overlay-pane) -- needed separately from `body` (where slides
// are appended) because scroll position/measurement has to happen against
// whichever element actually scrolls, and the two differ between the two
// call sites below.
function initSourceOverlayScroller(scrollHost, body, bookId, targetSlideNumber) {
    var state = {
        bookId: bookId,
        minLoaded: null,   // lowest slide_number currently in the DOM
        maxLoaded: null,   // highest slide_number currently in the DOM
        reachedTop: false,    // a fetch returned nothing below minLoaded
        reachedBottom: false, // a fetch returned nothing above maxLoaded
        loadingUp: false,
        loadingDown: false
    };

    var topStatus = document.createElement('div');
    topStatus.className = 'ai-source-edge-status';
    var bottomStatus = document.createElement('div');
    bottomStatus.className = 'ai-source-edge-status';

    body.innerHTML = '';
    var titleEl = document.createElement('div');
    titleEl.className = 'ai-source-title';
    body.appendChild(titleEl);
    body.appendChild(topStatus);
    var slidesWrap = document.createElement('div');
    slidesWrap.className = 'ai-source-slides-wrap';
    body.appendChild(slidesWrap);
    body.appendChild(bottomStatus);

    topStatus.textContent = 'جارٍ التحميل...';

    var targetNum = parseInt(targetSlideNumber, 10);
    fetchSlideRange(bookId, targetNum - SOURCE_OVERLAY_INITIAL_SPAN, targetNum + SOURCE_OVERLAY_INITIAL_SPAN)
        .then(function(got) {
            got.sort(function(a, b) { return a.slide_number - b.slide_number; });
            topStatus.textContent = '';
            if (!got.length) {
                body.innerHTML = '<div class="error-msg">تعذر تحميل الصفحة</div>';
                return;
            }
            titleEl.textContent = got[0].book_title + ' — صفحة ' + targetSlideNumber;
            // targetSlideNumber comes from a DOM attribute (data-slide-number),
            // always a string; data.slide_number is JSON, always a number.
            // Coerce before comparing (===) or the target never matches and
            // the accent border in style.css (.ai-source-target-slide) never
            // applies. targetNum (parsed above) is reused here for the same
            // reason.
            got.forEach(function(data) {
                slidesWrap.appendChild(buildSlideEl(data, data.slide_number === targetNum));
            });
            state.minLoaded = got[0].slide_number;
            state.maxLoaded = got[got.length - 1].slide_number;
            // Fewer results than requested on either side means that
            // side already hit the start/end of the book (missing rows are
            // simply absent from slides_range's response, same as a 404
            // from get_single_slide() for the same slide_number).
            if (state.minLoaded > targetNum - SOURCE_OVERLAY_INITIAL_SPAN) state.reachedTop = true;
            if (state.maxLoaded < targetNum + SOURCE_OVERLAY_INITIAL_SPAN) state.reachedBottom = true;

            var targetEl = slidesWrap.querySelector('.ai-source-target-slide');
            if (targetEl) targetEl.scrollIntoView({ block: 'center' });

            scrollHost.addEventListener('scroll', function() { onOverlayScroll(scrollHost, slidesWrap, topStatus, bottomStatus, state); });

            // With only the initial ±2 span loaded, the stack is often too
            // short to actually scroll the target away from scrollTop 0 even
            // after centering it -- so the "near top edge" condition is
            // already true right now, but nothing has fired a `scroll` event
            // yet to notice. Without this, the very first scroll gesture
            // (regardless of direction) is what ends up triggering the
            // up-batch load, which shifts content down and reads as "the
            // first move has to be a scroll-down or you hit a wall." Running
            // the same edge check once, right after layout, closes that gap.
            onOverlayScroll(scrollHost, slidesWrap, topStatus, bottomStatus, state);
        });
}

function onOverlayScroll(scrollHost, slidesWrap, topStatus, bottomStatus, state) {
    if (!state.reachedTop && !state.loadingUp && scrollHost.scrollTop < SOURCE_OVERLAY_EDGE_TRIGGER_PX) {
        loadMoreSlides('up', scrollHost, slidesWrap, topStatus, state);
    }
    var distanceFromBottom = scrollHost.scrollHeight - (scrollHost.scrollTop + scrollHost.clientHeight);
    if (!state.reachedBottom && !state.loadingDown && distanceFromBottom < SOURCE_OVERLAY_EDGE_TRIGGER_PX) {
        loadMoreSlides('down', scrollHost, slidesWrap, bottomStatus, state);
    }
}

function loadMoreSlides(direction, scrollHost, slidesWrap, statusEl, state) {
    var rangeStart, rangeEnd;
    if (direction === 'up') {
        state.loadingUp = true;
        rangeStart = state.minLoaded - SOURCE_OVERLAY_LAZY_BATCH;
        rangeEnd = state.minLoaded - 1;
    } else {
        state.loadingDown = true;
        rangeStart = state.maxLoaded + 1;
        rangeEnd = state.maxLoaded + SOURCE_OVERLAY_LAZY_BATCH;
    }
    statusEl.textContent = 'جارٍ التحميل...';

    fetchSlideRange(state.bookId, rangeStart, rangeEnd)
        .then(function(got) {
            got.sort(function(a, b) { return a.slide_number - b.slide_number; });
            statusEl.textContent = '';

            if (direction === 'up') {
                state.loadingUp = false;
                if (!got.length || got.length < SOURCE_OVERLAY_LAZY_BATCH) state.reachedTop = true;
                if (!got.length) return;
                // Prepending shifts every already-visible slide down by the
                // inserted content's height, which would otherwise read as
                // a visible jump. Same fix as restoreScrollOffset() above:
                // measure a stable anchor (the current first slide) before
                // and after the insertion, then adjust scrollTop by exactly
                // that delta so nothing appears to move on screen.
                var anchorEl = slidesWrap.firstElementChild;
                var beforeTop = anchorEl ? anchorEl.getBoundingClientRect().top : null;
                got.reverse().forEach(function(data) {
                    slidesWrap.insertBefore(buildSlideEl(data, false), slidesWrap.firstElementChild);
                });
                state.minLoaded = got[got.length - 1].slide_number;
                if (anchorEl) {
                    var afterTop = anchorEl.getBoundingClientRect().top;
                    scrollHost.scrollTop += (afterTop - beforeTop);
                }
            } else {
                state.loadingDown = false;
                if (!got.length || got.length < SOURCE_OVERLAY_LAZY_BATCH) state.reachedBottom = true;
                if (!got.length) return;
                // Appending below the current view never shifts anything
                // already on screen, so no scroll compensation is needed.
                got.forEach(function(data) {
                    slidesWrap.appendChild(buildSlideEl(data, false));
                });
                state.maxLoaded = got[got.length - 1].slide_number;
            }
        });
}


// From the main AI pane: a standalone overlay covering exactly the
// reader's own box (left: #ai-panel's own width, right: #sidebar's
// default width — see the earlier design discussion; an overlay doesn't
// need to track the sidebar's live resized width, it just sits on top of
// it either way). Only ever one of these open at a time.
function openSourceOverlayBesidePane(bookId, slideNumber) {
    var existing = document.getElementById('ai-source-overlay-pane');
    if (existing) existing.remove();

    var overlay = document.createElement('div');
    overlay.id = 'ai-source-overlay-pane';
    overlay.className = 'ai-source-overlay-pane';

    var closeBtn = document.createElement('button');
    closeBtn.className = 'ai-block-modal-close';
    closeBtn.type = 'button';
    closeBtn.title = 'إغلاق';
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', function() { overlay.remove(); });

    var body = document.createElement('div');
    body.className = 'ai-source-overlay-body';

    overlay.appendChild(closeBtn);
    overlay.appendChild(body);
    document.body.appendChild(overlay);

    // Outside-click closes just this overlay, never #ai-panel itself —
    // it's a sibling floating on top of the reader, not a backdrop
    // wrapping the panel.
    document.addEventListener('mousedown', function onOutside(e) {
        if (!overlay.contains(e.target)) {
            overlay.remove();
            document.removeEventListener('mousedown', onOutside);
        }
    });

    initSourceOverlayScroller(overlay, body, bookId, slideNumber);
}

// From the 🔍 block modal: NOT a second stacked modal (see design
// discussion) — a second box added into the SAME .ai-block-modal-overlay
// backdrop as the 🔍 modal itself, side by side. The overlay's own
// flex centering (align-items/justify-content: center, with a gap) then
// centers the PAIR as one group automatically, giving equal left/right
// margins with no extra positioning math -- this is exactly why a second
// independent overlay was rejected earlier (that would need duplicated
// "close both" wiring; this reuses the single existing backdrop's own
// outside-click-closes-everything behavior for free).
function openSourceOverlayBesideModal(modalOverlayEl, modalEl, bookId, slideNumber) {
    var existing = modalOverlayEl.querySelector('.ai-source-box');
    if (existing) existing.remove();

    modalOverlayEl.classList.add('paired');

    var box = document.createElement('div');
    box.className = 'ai-source-box';

    var closeBtn = document.createElement('button');
    closeBtn.className = 'ai-block-modal-close';
    closeBtn.type = 'button';
    closeBtn.title = 'إغلاق';
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', function() {
        box.remove();
        modalOverlayEl.classList.remove('paired');
    });

    var body = document.createElement('div');
    body.className = 'ai-source-overlay-body';

    box.appendChild(closeBtn);
    box.appendChild(body);
    // Inserted BEFORE modalEl in DOM order: this container's dir="rtl"
    // (inherited from <html>) means the flex row's first child renders at
    // the RIGHT edge and later children proceed leftward — so putting the
    // source box first in DOM puts it on the right and pushes modalEl
    // (now second) to the left, matching "modal on the user's left,
    // source overlay on their right" from the agreed design.
    modalOverlayEl.insertBefore(box, modalEl);

    initSourceOverlayScroller(box, body, bookId, slideNumber);
}

// Single delegated handler for every .ai-citation-link, wherever it
// appears (main pane or 🔍 modal) — distinguishes the two by whether the
// click happened inside an .ai-block-modal, per the two builders above.
document.addEventListener('click', function(e) {
    var link = e.target.closest('[data-ai-cite]');
    if (!link) return;
    e.preventDefault();
    var bookId = link.getAttribute('data-book-id');
    var slideNumber = link.getAttribute('data-slide-number');
    var modalEl = link.closest('.ai-block-modal');
    if (link.getAttribute('data-source') === 'ocr') {
        // A scanned page never uses the HTML slide overlay: it opens in the main reader, as a PDF tab.
        openAskScannedCitation(parseInt(bookId, 10), parseInt(link.getAttribute('data-pdf-page'), 10), e, modalEl, link.getAttribute('data-title'));
        return;
    }
    if (modalEl) {
        openSourceOverlayBesideModal(modalEl.parentElement, modalEl, bookId, slideNumber);
    } else {
        openSourceOverlayBesidePane(bookId, slideNumber);
    }
});

// The scanned document for a reserved id, from the OCR panel's list (loading it first if needed); null when
// the document no longer exists in the OCR database.
function ocrFindDoc(id) {
    function find() {
        for (var i = 0; i < ocrDocs.length; i++) { if (ocrDocs[i].id === id) return ocrDocs[i]; }
        return null;
    }
    var d = find();
    if (d) return Promise.resolve(d);
    return Promise.resolve(loadOcrLibrary(true)).then(find, function() { return null; });
}

// Opens a cited scanned page in the main reader (PDF tab at that PDF page; Ctrl/Cmd+click = new tab). The 🔍
// block modal covers the reader, so it is closed first; the Ask panel itself stays as it is. No search
// highlight is passed: an Ask question's words are not match words.
function openAskScannedCitation(id, pdfPage, srcEvent, modalEl, title) {
    if (isNaN(id)) return;
    var pane = document.getElementById('ai-source-overlay-pane');
    if (pane) pane.remove();
    if (modalEl) {
        var closeBtn = modalEl.querySelector('.ai-block-modal-close');
        if (closeBtn) closeBtn.click();
    }
    ocrFindDoc(id).then(function(doc) {
        // Gone from the OCR list: still open it, so the reader shows its own "document not found" state.
        if (!doc) doc = { id: id, db_id: null, title: title || resolveDocInfo(id).title || 'وثيقة ممسوحة', author: '', volume: '', kind: 'book', pdf_missing: false };
        ocrOpenDocument(doc, { pdf_page: isNaN(pdfPage) ? null : pdfPage }, srcEvent);
    });
}

(function() {
    if (document.getElementById('ai-scanned-style')) return;
    var st = document.createElement('style');
    st.id = 'ai-scanned-style';
    st.textContent = '.ai-source-clickable{cursor:pointer}.ai-source-clickable:hover{text-decoration:underline}' +
        '.ai-scope-ocr-arrow{display:inline-block;width:1.2em;cursor:pointer;user-select:none}' +
        '.reader-tab-gone .reader-tab-label{text-decoration:line-through;opacity:.75}';
    document.head.appendChild(st);
})();

function openBlockModal(block, citations, preloadedSnippets, listWrapper) {
    var overlay = document.createElement('div');
    overlay.className = 'ai-block-modal-overlay';

    var modal = document.createElement('div');
    modal.className = 'ai-block-modal';

    var closeBtn = document.createElement('button');
    closeBtn.className = 'ai-block-modal-close';
    closeBtn.type = 'button';
    closeBtn.title = 'إغلاق';
    closeBtn.textContent = '×';

    function close() {
        document.removeEventListener('keydown', onKeydown);
        overlay.remove();
    }
    function onKeydown(e) {
        if (e.key === 'Escape') close();
    }
    closeBtn.addEventListener('click', close);
    overlay.addEventListener('click', function(e) {
        if (e.target === overlay) close();
    });
    document.addEventListener('keydown', onKeydown);

    var qEl = document.createElement('div');
    qEl.className = 'ai-message user';
    qEl.textContent = block.question;

    var aEl = document.createElement('div');
    aEl.className = 'ai-message bot';
    aEl.innerHTML = linkifyCitationMarkers(escapeHtml(block.answer).replace(/\n/g, '<br>'));

    modal.appendChild(closeBtn);
    modal.appendChild(qEl);
    modal.appendChild(aEl);

    var cit = buildCitationsElements(citations);
    if (cit.toggle) {
        modal.appendChild(cit.toggle);
        modal.appendChild(cit.box);
    }

    modal.appendChild(buildActionsRow(block, citations, preloadedSnippets, listWrapper, close));

    overlay.appendChild(modal);
    document.body.appendChild(overlay);
}

function renderSavedBlock(block, preloadedSnippets, startExpanded) {
    var wrapper = document.createElement('div');
    wrapper.className = 'ai-history-block';

    var citations = block.citations || [];

    // Collapsed by default (question only) — click the question row to
    // expand the answer/citations/actions inline. A freshly-answered
    // question (startExpanded=true) opens already expanded, since it was
    // just asked; anything loaded from ask_history.db on panel reopen
    // starts collapsed.
    var headerRow = document.createElement('div');
    headerRow.className = 'ai-history-question-row';

    // Multi-select checkbox — only for blocks that are actually persisted
    // (real `id`), matching the same restriction ❌ مسح already has just
    // below (an in-flight/unsaved block can't be deleted from the DB
    // either way, individually or in bulk). stopPropagation so checking
    // it doesn't also trigger the row's own expand/collapse click handler.
    if (block.id) {
        var selectBox = document.createElement('input');
        selectBox.type = 'checkbox';
        selectBox.className = 'ai-history-select-checkbox';
        selectBox.title = 'تحديد للحذف الجماعي';
        selectBox.checked = aiSelectedBlockIds.has(block.id);
        selectBox.addEventListener('click', function(e) { e.stopPropagation(); });
        selectBox.addEventListener('change', function() {
            if (selectBox.checked) aiSelectedBlockIds.add(block.id);
            else aiSelectedBlockIds.delete(block.id);
            updateBulkDeleteButtonState();
        });
        headerRow.appendChild(selectBox);
        aiBlockWrappersById[block.id] = wrapper;
    }

    var arrow = document.createElement('span');
    arrow.className = 'ai-history-arrow';
    arrow.textContent = startExpanded ? '▾' : '▸';

    var qText = document.createElement('div');
    qText.className = 'ai-history-question';
    qText.textContent = block.question;

    var openBtn = document.createElement('button');
    openBtn.className = 'ai-history-open-btn';
    openBtn.type = 'button';
    openBtn.title = 'فتح في نافذة للقراءة';
    openBtn.textContent = '🔍';
    openBtn.addEventListener('click', function(e) {
        e.stopPropagation();
        openBlockModal(block, citations, preloadedSnippets, wrapper);
    });

    headerRow.appendChild(arrow);
    headerRow.appendChild(qText);
    headerRow.appendChild(openBtn);
    wrapper.appendChild(headerRow);

    var body = document.createElement('div');
    body.className = 'ai-history-body' + (startExpanded ? '' : ' hidden');

    var aMsg = document.createElement('div');
    aMsg.className = 'ai-message bot';
    aMsg.innerHTML = linkifyCitationMarkers(escapeHtml(block.answer).replace(/\n/g, '<br>'));
    body.appendChild(aMsg);

    var cit = buildCitationsElements(citations);
    if (cit.toggle) {
        body.appendChild(cit.toggle);
        body.appendChild(cit.box);
    }

    body.appendChild(buildActionsRow(block, citations, preloadedSnippets, wrapper, null));
    wrapper.appendChild(body);

    var expanded = !!startExpanded;
    headerRow.addEventListener('click', function() {
        expanded = !expanded;
        body.classList.toggle('hidden', !expanded);
        arrow.textContent = expanded ? '▾' : '▸';
    });

    aiMessages.appendChild(wrapper);
}

// Shared little "✓ تم النسخ" / "⚠ فشل النسخ" flash helper for copy buttons.
function flashCopyButton(btn, originalLabel, clipboardPromise) {
    clipboardPromise.then(function() {
        btn.textContent = '✓ تم النسخ';
        setTimeout(function() { btn.textContent = originalLabel; }, 1500);
    }).catch(function() {
        btn.textContent = '⚠ فشل النسخ';
        setTimeout(function() { btn.textContent = originalLabel; }, 1500);
    });
}

function addAIMessage(text, type) {
    var msg = document.createElement('div');
    msg.className = 'ai-message ' + type;
    msg.innerHTML = escapeHtml(text).replace(/\n/g, '<br>');

    if (type === 'bot') {
        var copyBtn = document.createElement('button');
        copyBtn.className = 'ai-copy-btn';
        copyBtn.type = 'button';
        copyBtn.title = 'نسخ';
        copyBtn.textContent = '📋 نسخ';
        copyBtn.addEventListener('click', function() {
            flashCopyButton(copyBtn, '📋 نسخ', navigator.clipboard.writeText(text));
        });
        msg.appendChild(copyBtn);
    }

    aiMessages.appendChild(msg);
    aiMessages.scrollTop = aiMessages.scrollHeight;
}

// ── Utilities ──
function debounce(fn, delay) {
    var timer;
    return function() {
        var args = arguments;
        clearTimeout(timer);
        timer = setTimeout(function() { fn.apply(null, args); }, delay);
    };
}

function escapeHtml(text) {
    var div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

// Turns the '⟦CITE:bookId:slideNumber⟧citation text⟦/CITE⟧' markers
// app.py's linkify_citations() leaves in block.answer into real <a>
// elements. A scanned page's marker is '⟦CITE:ocr:bookId:pdfPage⟧...' (the
// reserved id and the PDF page); markers without 'ocr:' are library
// citations, including every marker already stored in saved history.
// Must run AFTER escapeHtml() (see both call sites below) --
// these marker characters are deliberately outside anything escapeHtml
// touches (no '<', '>', '&', quotes), so they survive that pass intact
// and this is the only place they ever get turned into actual markup.
// Follows the same delegated-link convention as [data-hk-link] elsewhere
// in this file (see buildHkLink()) rather than inventing a new pattern.
var CITATION_MARKER_RE = /⟦CITE:(?:(ocr):)?(\d+):(\d+)⟧([\s\S]*?)⟦\/CITE⟧/g;

function linkifyCitationMarkers(html) {
    return html.replace(CITATION_MARKER_RE, function(_, src, bookId, page, citationText) {
        if (src === 'ocr') {
            return '<a href="javascript:void(0)" class="ai-citation-link ai-citation-ocr" data-ai-cite ' +
                'data-source="ocr" data-book-id="' + bookId + '" data-pdf-page="' + page + '">' +
                citationText + '</a>';
        }
        return '<a href="javascript:void(0)" class="ai-citation-link" data-ai-cite ' +
            'data-source="library" data-book-id="' + bookId + '" data-slide-number="' + page + '">' +
            citationText + '</a>';
    });
}

// ── Console log panel ──
// Polls /api/logs while the panel is open and appends new lines to the
// panel, mirroring app.py's stdout/stderr (startup messages, [INFO]/
// [WARN] lines, tracebacks, Flask's own request logs). Polling only runs
// while the panel is actually visible — no point hitting the server
// every second or two for a panel nobody's looking at — but the
// sequence cursor (logsSeq) persists across opens/closes, so reopening
// the panel later only fetches what's new since it was last open, not
// the whole buffer again. The very first open of a session passes
// since=0, which the server treats as "give me everything currently
// buffered" — so even messages printed before the panel was ever opened
// (e.g. the initial "Starting server..." line) still show up once.
var logPanelOpen = false;
var logsSeq = 0;
var logsPollTimer = null;
var LOG_POLL_INTERVAL_MS = 1500;
var LOG_MAX_DOM_LINES = 500; // trim old lines so a long session doesn't bloat the DOM

function toggleLogPanel() {
    logPanelOpen = !logPanelOpen;
    document.getElementById('log-panel').classList.toggle('show', logPanelOpen);
    setTopBtnOn('btn-logs-toggle', logPanelOpen);
    if (logPanelOpen) {
        pollLogs();
        logsPollTimer = setInterval(pollLogs, LOG_POLL_INTERVAL_MS);
    } else {
        stopLogPolling();
    }
}

function closeLogPanel() {
    logPanelOpen = false;
    document.getElementById('log-panel').classList.remove('show');
    setTopBtnOn('btn-logs-toggle', false);
    stopLogPolling();
}

function stopLogPolling() {
    if (logsPollTimer) {
        clearInterval(logsPollTimer);
        logsPollTimer = null;
    }
}

function pollLogs() {
    fetch('/api/logs?since=' + logsSeq)
        .then(function(res) { return res.json(); })
        .then(function(data) {
            if (!data.lines || !data.lines.length) return;
            var content = document.getElementById('log-content');
            var atBottom = content.scrollTop + content.clientHeight >= content.scrollHeight - 10;
            data.lines.forEach(function(line) {
                var div = document.createElement('div');
                div.className = 'log-line';
                div.textContent = line.text;
                content.appendChild(div);
                logsSeq = line.seq;
            });
            while (content.children.length > LOG_MAX_DOM_LINES) {
                content.removeChild(content.firstChild);
            }
            if (atBottom) content.scrollTop = content.scrollHeight;
        })
        .catch(function() {
            // Server unreachable (e.g. mid-shutdown) — the shutdown flow
            // already surfaces that; nothing extra to do here.
        });
}

// ── Shutdown flow ──
// Ported from the Hub proxy's landing.html confirm/shutdown pattern,
// adapted for a single standalone Flask process rather than the Hub's
// several tracked backend processes: same confirm-overlay UX, same
// "network error on the shutdown response is expected and fine" handling
// (the process exits mid-response, so the fetch's own response is never
// actually received), same swap to a full-page dead message afterward.
(function setupShutdown() {
    var overlay = document.getElementById('shutdown-confirm-overlay');
    var deadMsg = document.getElementById('shutdown-dead-msg');

    document.getElementById('shutdown-confirm-no').addEventListener('click', function() {
        overlay.classList.remove('show');
    });

    document.getElementById('shutdown-confirm-yes').addEventListener('click', function() {
        overlay.classList.remove('show');
        fetch('/api/shutdown', { method: 'POST' })
            .catch(function() {
                // The server exits mid-response — a network error here is
                // expected and does not indicate anything went wrong.
            })
            .finally(function() {
                document.getElementById('top-bar').style.display = 'none';
                document.getElementById('sidebar').style.display = 'none';
                document.getElementById('reader').style.display = 'none';
                var aiPanel = document.getElementById('ai-panel');
                if (aiPanel) aiPanel.style.display = 'none';
                // Log panel: close it (also stops its polling) so it doesn't linger.
                closeLogPanel();
                // Left-edge rail and Mailbox/Chat drawers (side-drawers.js).
                var sideRailEl = document.getElementById('side-rail');
                if (sideRailEl) sideRailEl.style.display = 'none';
                document.querySelectorAll('.side-drawer').forEach(function(d) { d.style.display = 'none'; });
                // The categories curtain (#cat-curtain) is a separate
                // fixed-position overlay (z-index: 1500) that sits above
                // this dead-message page (z-index: 600) — hiding the panels
                // above doesn't touch it, so if it was left open/expanded
                // it would keep rendering on top of the exit page until
                // manually closed via its own × button. Force it fully
                // hidden here regardless of its current open/closed state,
                // the same way the other panels are forced hidden above —
                // nothing about preserving its state matters once the
                // server is shutting down.
                var catCurtainEl = document.getElementById('cat-curtain');
                if (catCurtainEl) catCurtainEl.style.display = 'none';
                // Same for the scanned-library curtain (#ocr-curtain) and the
                // scanned reader, otherwise they linger over the exit page.
                ['ocr-curtain', 'scanned-view', 'pdf-pane', 'tab-strip'].forEach(function(id) {
                    var el = document.getElementById(id);
                    if (el) el.style.display = 'none';
                });
                deadMsg.classList.add('show');
            });
    });
})();


// ═══════════════════════════════════════════════════════════════
//  Hadith Knowledge Graph search (الحديث)
//
//  Replaces the old narrators-only overlay. Two independent layers live
//  inside one overlay:
//    - hkSearchState: one persistent entry per search mode (hadith / group
//      / rawi / topic / aqwal), holding that mode's last query + results +
//      scroll position. Never destroyed by drilling into detail views —
//      switching back to "نتائج البحث" restores it exactly as left.
//    - hkDetailStack: an unlimited-depth stack of detail views pushed to
//      as internal links are clicked (narrator -> critic -> narrator -> ...).
//      A back button pops one level; the results button (present in both
//      layers) always jumps straight back to the results layer in one
//      click, regardless of stack depth.
//  Both layers persist across modal close/reopen (only reset on an
//  explicit new top-level search), so reopening the modal restores the
//  last view rather than starting over.
// ═══════════════════════════════════════════════════════════════

var HK_MODES = ['hadith', 'group', 'rawi', 'topic', 'aqwal', 'alem', 'book'];
var hkMode = 'hadith';
var hkActiveLayer = 'results';   // 'results' | 'detail'
var hkSearchState = {};          // mode -> { query, hits, offset, hasMore, summary, scrollTop }
HK_MODES.forEach(function(m) { hkSearchState[m] = { query: '', hits: null, offset: 0, hasMore: false, summary: 'اكتب للبحث', scrollTop: 0 }; });
// Detail stack is now per-mode: switching modes shows that mode's OWN
// drill-down history, isolated from the others — "السابق" only ever
// unwinds clicks made while in the current mode, never crosses into a
// different mode's trail. The persistent-results behavior is unchanged:
// each mode's last search/scroll position is still preserved regardless.
var hkDetailStacks = {};         // mode -> [{ type, id, data }]
HK_MODES.forEach(function(m) { hkDetailStacks[m] = []; });
var hkModeLayer = {};            // mode -> 'results' | 'detail' (which layer that mode was left on)
HK_MODES.forEach(function(m) { hkModeLayer[m] = 'results'; });

// 'xref' pseudo-mode: deliberately NOT added to HK_MODES, so it has no
// .hk-mode-tab and hkSwitchMode (which validates against HK_MODES) can
// never be called with it — it's unreachable via the UI, only ever set
// programmatically. Used as an isolated landing spot for hadith detail
// views opened via a cross-reference click (xrefSpanClickHandler below)
// from the library reader or the Qur'an overlay. Without this, such a
// click pushed onto hkDetailStacks[whatever hkMode happened to be left
// on] — mingling an unrelated xref jump into the user's own hadith-search
// drill-down trail. Mirrors QP_XREF_MODE's identical fix in qp.js.
var HK_XREF_MODE = 'xref';
hkSearchState[HK_XREF_MODE] = { query: '', hits: null, offset: 0, hasMore: false, summary: 'اكتب للبحث', scrollTop: 0 };
hkDetailStacks[HK_XREF_MODE] = [];
hkModeLayer[HK_XREF_MODE] = 'results';

var hkOverlay = document.getElementById('hk-overlay');
var hkModalTitle = document.getElementById('hk-modal-title');
var hkResultsPane = document.getElementById('hk-results-pane');
var hkDetailPane = document.getElementById('hk-detail-pane');
var hkSearchInput = document.getElementById('hk-search-input');
var hkSearchClear = document.getElementById('hk-search-clear');
var hkResultsSummary = document.getElementById('hk-results-summary');
var hkResultsList = document.getElementById('hk-results-list');
var hkDetailBody = document.getElementById('hk-detail-body');
// Step 6 (crossref_remaining_plan.md): the Hadith module's own nass view
// (hkRenderHadith) gets xref spans too (ayah citations found inside a
// hadith's own text) — reuses the same delegated click handler and span
// classes wired up for the library reader earlier in this file, bound
// here instead since hk-detail-body doesn't exist yet at that point in
// the script's top-to-bottom execution.
if (typeof xrefSpanClickHandler !== 'undefined' && hkDetailBody) {
    hkDetailBody.addEventListener('click', xrefSpanClickHandler);
}
var hkRawiFilters = document.getElementById('hk-rawi-filters');
var hkFilterBukhari = document.getElementById('hk-filter-bukhari');
var hkFilterMuslim = document.getElementById('hk-filter-muslim');

var HK_MODE_TITLES = {
    hadith: 'بحث نص الحديث', group: 'بحث المتون المجمعة', rawi: 'بحث الرواة',
    topic: 'بحث الموضوعات', aqwal: 'بحث أقوال النقّاد',
    alem: 'الأئمة والنقّاد', book: 'الكتب'
};
var HK_HUKM_CLASS = { 0: 'hk-badge-sahih', 1: 'hk-badge-hasan', 2: 'hk-badge-daif', 3: 'hk-badge-daif' };

// Independent from the library reader's `tashkeelVisible` and Quran
// Pedia's own `qpTashkeelVisible` (see qp.js) — each of the three sections
// remembers its own on/off state, by design, rather than sharing one
// global switch.
var hkTashkeelVisible = true;

function setupHkTashkeelToggle() {
    var btn = document.getElementById('hk-btn-tashkeel');
    if (!btn) return;
    btn.addEventListener('click', function() {
        hkTashkeelVisible = !hkTashkeelVisible;
        btn.classList.toggle('active-toggle', !hkTashkeelVisible);
        btn.textContent = hkTashkeelVisible ? '◌ التشكيل' : '◌ بدون تشكيل';

        // Both render targets below are themselves the scrolling container
        // (overflow-y:auto directly on #hk-detail-body / .hk-results-list),
        // and both fully rebuild via innerHTML — which resets scrollTop to
        // 0 the instant it's cleared. Save/restore it explicitly so
        // toggling mid-scroll doesn't snap the view back to the top.
        var scrollHost = hkActiveLayer === 'detail' ? hkDetailBody : hkResultsList;
        var savedScroll = scrollHost.scrollTop;

        // Rebuild the currently-visible layer straight from its already-
        // fetched source data (hkSearchState[hkMode].hits, or the detail
        // stack entry's own .data) rather than touching the live DOM in
        // place — that source data still has its original tashkeel intact
        // regardless of the last toggle, so this works cleanly in both
        // directions (stripping OR restoring) with no separate "original
        // copy" cache needed, unlike a DOM-destructive strip would require.
        if (hkActiveLayer === 'detail') {
            var stack = hkDetailStacks[hkMode];
            var top = stack[stack.length - 1];
            if (top) renderHkDetailEntry(top);
        } else {
            renderHkResultsFromState();
        }

        scrollHost.scrollTop = savedScroll;
    });
}

// Applied at the tail of every Hadith render path (results list, detail
// body, and the isnad-tree widget) — strips tashkeel from whatever was
// just built if the toggle is currently off. A no-op while it's on, since
// the source data (and therefore the freshly-built HTML) already has its
// tashkeel intact.
//
// Deliberately walks text nodes (TreeWalker) instead of doing
// container.innerHTML = stripTashkeel(container.innerHTML): the isnad-tree
// widget (hk-tree.js) builds real DOM with addEventListener-bound click
// handlers on its nodes (narrator clicks, sahabi filter, etc.) — replacing
// innerHTML as a string would silently destroy every one of those
// listeners. Walking and rewriting only Text nodes' data leaves all
// existing elements/listeners untouched everywhere, not just for the tree.
function hkApplyTashkeelToContainer(container) {
    if (hkTashkeelVisible || !container) return;
    var walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, null, false);
    var node;
    while ((node = walker.nextNode())) {
        node.nodeValue = stripTashkeel(node.nodeValue);
    }
}


// الدرر (#dorar-overlay) and الترجمات (#eng-overlay) — unlike hk/qp, these
// hold no App-side state at all; their content is a standalone iframe that
// manages itself entirely, so open/close is just the .show toggle, same
// convention as hkOverlay/qpOverlay's own close (state left untouched,
// reopening restores whatever the iframe's own page was showing).
// Top-bar "on" tint for overlay-opener buttons: tinted while the overlay is
// open, back to untinted on every close path.
function setTopBtnOn(btnId, on) {
    var b = document.getElementById(btnId);
    if (b) b.classList.toggle('active-toggle', !!on);
}

function setupDorarEng() {
    function wire(overlayId, openBtnId, closeBtnId) {
        var overlay = document.getElementById(overlayId);
        function setShown(on) {
            overlay.classList.toggle('show', on);
            setTopBtnOn(openBtnId, on);
        }
        document.getElementById(openBtnId).addEventListener('click', function() { setShown(true); });
        document.getElementById(closeBtnId).addEventListener('click', function() { setShown(false); });
        // Same click-outside-to-close convention as hkOverlay/qpOverlay: only
        // closes when the click lands on the overlay backdrop itself (e.target
        // === overlay), never when it lands on the modal box or, crucially,
        // inside the iframe — clicks inside an iframe never bubble to the
        // parent document at all, so this can only ever fire from the backdrop.
        overlay.addEventListener('click', function(e) { if (e.target === overlay) setShown(false); });
    }
    wire('dorar-overlay', 'btn-dorar-toggle', 'close-dorar');
    wire('eng-overlay', 'btn-eng-toggle', 'close-eng');
}

function setupHkSearch() {
    document.getElementById('btn-hk-toggle').addEventListener('click', openHkOverlay);
    document.getElementById('close-hk').addEventListener('click', closeHkOverlay);
    document.getElementById('hk-detail-back').addEventListener('click', hkPopDetail);
    document.getElementById('hk-detail-results').addEventListener('click', function() {
        if (hkMode === HK_XREF_MODE) hkLeaveXrefMode(); else hkShowResultsLayer();
    });

    fetch('/api/hk/meta/ranks').then(function(r) { return r.json(); }).then(function(data) {
        var sel = document.getElementById('hk-filter-rank');
        (data.ranks || []).forEach(function(r) {
            var opt = document.createElement('option');
            opt.value = r.rankNo;
            opt.textContent = r.rank;
            sel.appendChild(opt);
        });
    }).catch(function(err) { console.error('failed to load rank list', err); });
    document.getElementById('hk-filter-rank').addEventListener('change', function() {
        if (hkMode === 'rawi') performHkSearch('rawi', hkSearchState.rawi.query);
    });

    document.querySelectorAll('.hk-mode-tab').forEach(function(tab) {
        tab.addEventListener('click', function() { hkSwitchMode(tab.getAttribute('data-mode')); });
    });

    hkSearchInput.addEventListener('input', debounce(function() {
        var q = hkSearchInput.value.trim();
        hkSearchClear.classList.toggle('hidden', q.length === 0);
        hkSearchState[hkMode].query = q;
        var browsable = ['alem', 'book', 'topic'].indexOf(hkMode) !== -1;
        if (q.length < 2 && !(browsable && q.length === 0)) {
            hkSearchState[hkMode].hits = null;
            hkSearchState[hkMode].summary = 'اكتب للبحث';
            renderHkResultsFromState();
            return;
        }
        performHkSearch(hkMode, q);
    }, 250));

    hkSearchInput.addEventListener('keydown', function(e) {
        if (e.key === 'Escape') hkClearSearchBox();
    });
    hkSearchClear.addEventListener('click', hkClearSearchBox);

    hkFilterBukhari.addEventListener('change', function() { if (hkMode === 'rawi') performHkSearch('rawi', hkSearchState.rawi.query); });
    hkFilterMuslim.addEventListener('change', function() { if (hkMode === 'rawi') performHkSearch('rawi', hkSearchState.rawi.query); });

    hkOverlay.addEventListener('click', function(e) { if (e.target === hkOverlay) closeHkOverlay(); });
}

function hkClearSearchBox() {
    hkSearchInput.value = '';
    hkSearchClear.classList.add('hidden');
    hkSearchState[hkMode].query = '';
    var browsable = ['alem', 'book', 'topic'].indexOf(hkMode) !== -1;
    if (browsable) {
        performHkSearch(hkMode, '');
    } else {
        hkSearchState[hkMode].hits = null;
        hkSearchState[hkMode].summary = 'اكتب للبحث';
        renderHkResultsFromState();
    }
    hkSearchInput.focus();
}

function openHkOverlay() {
    // Bring-to-front: see qp.js's qpHkOverlayZBase comment for why this is
    // needed (both overlays share the same static z-index, so without this
    // the DOM-order winner never changes regardless of open order).
    if (typeof qpHkOverlayZBase !== 'undefined') {
        hkOverlay.style.zIndex = ++qpHkOverlayZBase;
    }
    hkOverlay.classList.add('show');
    setTopBtnOn('btn-hk-toggle', true);
    // Restore exactly where THIS mode was left off (each mode remembers
    // its own layer + detail stack independently).
    if (hkModeLayer[hkMode] === 'detail' && hkDetailStacks[hkMode].length) {
        hkShowDetailLayer();
    } else {
        hkShowResultsLayer();
    }
}

function closeHkOverlay() {
    hkOverlay.classList.remove('show');
    setTopBtnOn('btn-hk-toggle', false);
    // State intentionally left untouched — reopening restores this view.
}

function hkSwitchMode(mode) {
    if (HK_MODES.indexOf(mode) === -1) return;
    hkMode = mode;
    document.querySelectorAll('.hk-mode-tab').forEach(function(t) {
        t.classList.toggle('active', t.getAttribute('data-mode') === mode);
    });
    hkRawiFilters.classList.toggle('hidden', mode !== 'rawi');
    hkSearchInput.value = hkSearchState[mode].query;
    hkSearchClear.classList.toggle('hidden', !hkSearchState[mode].query);
    hkModalTitle.textContent = HK_MODE_TITLES[mode] || 'بحث الحديث';
    // Restore whichever layer this mode was left on, with its own
    // isolated detail stack — never the other modes' drill-down trail.
    if (hkModeLayer[mode] === 'detail' && hkDetailStacks[mode].length) {
        hkShowDetailLayer();
    } else {
        hkShowResultsLayer();
    }

    // alem/book/topic are browsable even without typing a query (small,
    // navigable sets) — auto-load the first page the first time this mode
    // is opened in this session, same as clicking "بحث" with an empty box.
    if (['alem', 'book', 'topic'].indexOf(mode) !== -1 && hkSearchState[mode].hits === null) {
        performHkSearch(mode, '');
    }
}

function hkShowResultsLayer() {
    hkActiveLayer = 'results';
    hkModeLayer[hkMode] = 'results';
    hkDetailPane.classList.add('hidden');
    hkResultsPane.classList.remove('hidden');
    hkModalTitle.textContent = HK_MODE_TITLES[hkMode] || 'بحث الحديث';
    document.querySelector('.hk-modal').classList.remove('hk-modal-tree-mode');
    renderHkResultsFromState();
    void hkResultsList.offsetHeight;   // force layout flush after the hidden->flex
                                        // toggle above, so scrollTop below lands
                                        // against a settled height, not a possibly-
                                        // still-collapsed one from the same tick
    hkResultsList.scrollTop = hkSearchState[hkMode].scrollTop || 0;
}

function hkShowDetailLayer() {
    hkActiveLayer = 'detail';
    hkModeLayer[hkMode] = 'detail';
    hkResultsPane.classList.add('hidden');
    hkDetailPane.classList.remove('hidden');
    var stack = hkDetailStacks[hkMode];
    var top = stack[stack.length - 1];
    if (top) renderHkDetailEntry(top);
}

var HK_SEARCH_ENDPOINTS = {
    hadith: 'hadiths', group: 'groups', rawi: 'rawis',
    topic: 'topics', aqwal: 'aqwal', alem: 'alems', book: 'books'
};
var HK_PAGE_SIZE = 30;

function performHkSearch(mode, query, append) {
    var state = hkSearchState[mode];
    var offset = append ? state.hits.length : 0;
    if (!append) {
        state.summary = 'جارٍ البحث...';
        if (hkMode === mode) hkResultsSummary.textContent = state.summary;
    }

    // topic mode with an empty query browses the root of the topic tree
    // (a plain listing, not FTS) — everything else uses /search/<endpoint>,
    // which for alem/book also doubles as "browse all" when q is empty.
    var url, resultsKey;
    if (mode === 'topic' && !query) {
        url = '/api/hk/topics?limit=' + HK_PAGE_SIZE + '&offset=' + offset;
        resultsKey = 'topics';
    } else {
        var params = new URLSearchParams({ q: query, limit: String(HK_PAGE_SIZE), offset: String(offset) });
        if (mode === 'rawi') {
            if (hkFilterBukhari.checked) params.set('is_bukhari', '1');
            if (hkFilterMuslim.checked) params.set('is_muslim', '1');
            var rankVal = document.getElementById('hk-filter-rank').value;
            if (rankVal) params.set('rank_no', rankVal);
        }
        url = '/api/hk/search/' + HK_SEARCH_ENDPOINTS[mode] + '?' + params.toString();
        resultsKey = 'hits';
    }

    fetch(url)
        .then(function(res) { if (!res.ok) throw new Error('HK search failed: ' + res.status); return res.json(); })
        .then(function(data) {
            var newHits = data[resultsKey] || data.hits || [];
            state.hits = append ? state.hits.concat(newHits) : newHits;
            state.hasMore = !!data.hasMore;
            state.summary = state.hits.length ? (state.hits.length + ' نتيجة' + (state.hasMore ? '+' : '')) : 'لا توجد نتائج مطابقة';
            if (hkMode === mode) renderHkResultsFromState();
        })
        .catch(function(err) {
            console.error(err);
            state.summary = 'حدث خطأ أثناء البحث';
            if (hkMode === mode) renderHkResultsFromState();
        });
}

function renderHkResultsFromState() {
    var state = hkSearchState[hkMode];
    hkResultsSummary.textContent = state.summary;
    hkResultsList.innerHTML = '';
    if (!state.hits) return;
    state.hits.forEach(function(hit) { hkResultsList.appendChild(hkBuildResultCard(hkMode, hit)); });
    if (state.hasMore) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'hk-load-more-btn';
        btn.textContent = 'تحميل المزيد';
        btn.addEventListener('click', function() {
            btn.textContent = 'جارٍ التحميل...';
            btn.disabled = true;
            performHkSearch(hkMode, state.query, true);
        });
        hkResultsList.appendChild(btn);
    }
    hkApplyTashkeelToContainer(hkResultsList);
}

function hkBuildResultCard(mode, hit) {
    var row = document.createElement('div');
    row.className = 'search-result-item hk-result-card';

    if (mode === 'hadith') {
        row.innerHTML =
            '<div class="result-title">' + escapeHtml(hit.bookName) + ' &middot; #' + hit.noInBook + '</div>' +
            '<div class="hk-badges">' + hkHukmBadge(hit.hukmNo, hit.hukm) + hkTypeBadge(hit.type) + '</div>' +
            '<div class="result-meta hk-preview">' + escapeHtml(hkTruncate(hit.taraf, 160)) + '</div>';
        row.addEventListener('click', function() { hkPushDetail('hadith', hit.hadithId); });
    } else if (mode === 'group') {
        row.innerHTML =
            '<div class="result-meta hk-preview">' + escapeHtml(hkTruncate(hit.nass, 180)) + '</div>' +
            (HK_GROUP_BADGES_ENABLED ? '<div class="hk-badges">' + hkHukmBadge(hit.hukmNo) +
            '<span class="hk-badge hk-badge-muted">' + hit.bookCount + ' كتب</span>' +
            '<span class="hk-badge hk-badge-muted">' + hit.repeatQty + ' رواية</span></div>' : '');
        row.addEventListener('click', function() { hkPushDetail('group', hit.groupId); });
    } else if (mode === 'rawi') {
        row.innerHTML =
            '<div class="result-title">' + escapeHtml(hit.nickname || hit.name) + '</div>' +
            '<div class="result-meta hk-subline">' + escapeHtml(hit.rank || '') + '</div>' +
            '<div class="hk-badges">' +
                (hit.isBukhari ? '<span class="hk-badge hk-badge-muted">روى له البخاري</span>' : '') +
                (hit.isMuslim ? '<span class="hk-badge hk-badge-muted">روى له مسلم</span>' : '') +
            '</div>';
        row.addEventListener('click', function() { hkPushDetail('rawi', hit.rawiId); });
    } else if (mode === 'topic') {
        row.innerHTML = '<div class="result-title">' + escapeHtml(hit.name) + '</div>';
        row.addEventListener('click', function() { hkPushDetail('topic', hit.topicId); });
    } else if (mode === 'aqwal') {
        row.innerHTML =
            '<div class="result-meta hk-preview">' + escapeHtml(hkTruncate(hit.qawl, 160)) + '</div>' +
            '<div class="result-meta hk-subline">' + escapeHtml(hit.alemName) + ' عن ' + escapeHtml(hit.rawiName) + '</div>';
        row.addEventListener('click', function() { hkPushDetail('rawi', hit.rawiId); });
    } else if (mode === 'alem') {
        row.innerHTML =
            '<div class="result-title">' + escapeHtml(hit.shuhra || hit.name) + '</div>' +
            '<div class="result-meta hk-subline">' +
                (hit.tabaka ? 'الطبقة ' + hit.tabaka : '') +
                (hit.deathYear ? ' &middot; ت ' + hit.deathYear : '') + '</div>' +
            '<div class="hk-badges"><span class="hk-badge hk-badge-muted">' + hit.aqwalQty + ' قولاً</span></div>';
        row.addEventListener('click', function() { hkPushDetail('alem', hit.alemId); });
    } else if (mode === 'book') {
        row.innerHTML =
            '<div class="result-title">' + escapeHtml(hit.name) + '</div>' +
            '<div class="result-meta hk-subline">' + escapeHtml(hit.authorName || '') + '</div>' +
            '<div class="hk-badges">' +
                (hit.tasnif ? '<span class="hk-badge hk-badge-muted">' + escapeHtml(hit.tasnif) + '</span>' : '') +
                '<span class="hk-badge hk-badge-muted">' + hit.hadithQty + ' حديث</span></div>';
        row.addEventListener('click', function() { hkPushDetail('book', hit.bookId); });
    }
    return row;
}

function hkHukmBadge(hukmNo, label) {
    var cls = HK_HUKM_CLASS[hukmNo] || 'hk-badge-muted';
    return '<span class="hk-badge ' + cls + '">' + escapeHtml(label || '') + '</span>';
}
function hkTypeBadge(label) {
    return label ? '<span class="hk-badge hk-badge-muted">' + escapeHtml(label) + '</span>' : '';
}
function hkTruncate(s, n) {
    if (!s) return '';
    return s.length > n ? s.slice(0, n) + '…' : s;
}

// ── Detail stack (isolated per mode — see hkDetailStacks) ──

// The actual scrollable element for whatever is currently mounted in the
// detail body. The tree/table widget scrolls its own inner container
// (wide diagram, independent of the modal body); every other entry type
// scrolls hkDetailBody itself. Shared by both the push-time capture below
// and the pop/render-time restore in renderHkDetailEntry, so there's one
// definition of "what's scrollable right now" instead of two.
function hkCurrentScrollHost() {
    var treeContainer = hkDetailBody.querySelector('.hk-tree-widget-container');
    return treeContainer || hkDetailBody;
}

function hkPushDetail(type, id, focusHadithId) {
    var stack = hkDetailStacks[hkMode];
    // Only capture the results-layer scroll when actually leaving it (first
    // push from a clean results view). hkResultsList is display:none for any
    // later push made while already inside the detail stack, and a hidden
    // element always reads scrollTop as 0 — capturing unconditionally here
    // would silently clobber the correct saved value with 0 on every push
    // past the first.
    if (stack.length === 0) hkSearchState[hkMode].scrollTop = hkResultsList.scrollTop;
    // Also remember where the user was on the entry they're navigating
    // AWAY from (if any) — restored automatically when they later pop
    // back to it. Consume-once: renderHkDetailEntry clears this after
    // restoring it, so a later unrelated re-render of the same entry
    // doesn't snap back to a stale position.
    if (stack.length) stack[stack.length - 1].savedScrollTop = hkCurrentScrollHost().scrollTop;
    stack.push({ type: type, id: id, data: null,
                 focusHadithId: focusHadithId || null, focusPendingScroll: !!focusHadithId });
    hkShowDetailLayer();
    hkLoadDetail(stack[stack.length - 1]);
}

function hkPopDetail() {
    var stack = hkDetailStacks[hkMode];
    if (stack.length) stack.pop();
    if (stack.length === 0) {
        if (hkMode === HK_XREF_MODE) hkLeaveXrefMode(); else hkShowResultsLayer();
    } else {
        renderHkDetailEntry(stack[stack.length - 1]);
    }
}

// Leaving the hidden 'xref' pseudo-mode (reached via a citation click) lands
// on the real hadith tab, so the tab tint, title and search box are valid.
function hkLeaveXrefMode() {
    hkDetailStacks[HK_XREF_MODE] = [];
    hkModeLayer[HK_XREF_MODE] = 'results';
    hkSwitchMode('hadith');
    hkShowResultsLayer();
}

function hkLoadDetail(entry) {
    hkDetailBody.innerHTML = '<div class="loading-msg" style="padding:16px">جارٍ التحميل...</div>';
    var endpoint = {
        hadith: '/api/hk/hadith/', group: '/api/hk/group/', rawi: '/api/hk/rawi/',
        alem: '/api/hk/alem/', book: '/api/hk/book/', topic: '/api/hk/topic/',
        tree: '/api/hk/group/'
    }[entry.type];
    if (!endpoint) return;

    var stack = hkDetailStacks[hkMode];

    if (entry.type === 'tree') {
        // treeState lives on the entry itself (not entry.data, which gets
        // replaced wholesale on every companion-filter refetch) — this is
        // what lets returning to this exact tree, even after navigating
        // away to a narrator and back, restore the same view/sort/traced
        // path/filter instead of starting over.
        if (!entry.treeState) entry.treeState = {};
        fetch(endpoint + entry.id + '/tree')
            .then(function(res) { if (!res.ok) throw new Error('tree fetch failed'); return res.json(); })
            .then(function(data) {
                entry.data = data;
                entry.allSahabis = data.sahabis || []; // full list, cached — see hk-tree.js docstring
                if (stack[stack.length - 1] === entry) renderHkDetailEntry(entry);
            })
            .catch(function(err) {
                console.error(err);
                if (stack[stack.length - 1] === entry) {
                    hkDetailBody.innerHTML = '<div class="loading-msg" style="padding:16px">حدث خطأ في تحميل الشجرة</div>';
                }
            });
        return;
    }

    var detailUrl = endpoint + entry.id +
        ((entry.type === 'group' && entry.focusHadithId) ? ('?focus=' + entry.focusHadithId) : '');
    fetch(detailUrl)
        .then(function(res) { if (!res.ok) throw new Error('detail fetch failed'); return res.json(); })
        .then(function(data) {
            entry.data = data;
            if (stack[stack.length - 1] === entry) renderHkDetailEntry(entry);
            // Narrator dossiers show a "من مروياته" section, but that list
            // lives at a separate endpoint (not bundled into /rawi/<id>,
            // to keep that response light) — fetch it right after and
            // re-render once it arrives.
            if (entry.type === 'rawi') {
                fetch('/api/hk/rawi/' + entry.id + '/hadiths?limit=20&offset=0')
                    .then(function(res) { return res.json(); })
                    .then(function(hData) {
                        entry.data.hadithsData = { items: hData.hadiths || [], hasMore: !!hData.hasMore };
                        if (stack[stack.length - 1] === entry) renderHkDetailEntry(entry);
                    })
                    .catch(function(err) { console.error('rawi hadiths fetch failed', err); });
            }
        })
        .catch(function(err) {
            console.error(err);
            if (stack[stack.length - 1] === entry) {
                hkDetailBody.innerHTML = '<div class="loading-msg" style="padding:16px">حدث خطأ في التحميل</div>';
            }
        });
}

function renderHkDetailEntry(entry) {
    if (!entry.data) { hkDetailBody.innerHTML = '<div class="loading-msg" style="padding:16px">جارٍ التحميل...</div>'; return; }
    var d = entry.data;
    // The tree view needs meaningfully more room than every other page in
    // this modal (wide layered diagram, or a wide sortable table) — widen
    // (and, more modestly, heighten) the modal only while a tree entry is
    // the one actually showing, reverting for every other detail type.
    document.querySelector('.hk-modal').classList.toggle('hk-modal-tree-mode', entry.type === 'tree');
    if (entry.type === 'hadith') {
        hkModalTitle.textContent = d.bookName + ' #' + d.noInBook;
        hkDetailBody.innerHTML = hkRenderHadith(d);
        applyXrefToHadithNass(entry);
    }
    else if (entry.type === 'group') { hkModalTitle.textContent = 'متن مجمَّع'; hkDetailBody.innerHTML = hkRenderGroup(d, entry.focusHadithId);
        // Landing from a slide citation: bring the matched narration into view once.
        if (entry.focusHadithId && entry.focusPendingScroll) {
            entry.focusPendingScroll = false;
            var focusEl = hkDetailBody.querySelector('.hk-focus');
            if (focusEl && focusEl.scrollIntoView) focusEl.scrollIntoView({ block: 'center' });
        }
    }
    else if (entry.type === 'rawi') { hkModalTitle.textContent = d.nickname || d.name; hkDetailBody.innerHTML = hkRenderRawi(d); }
    else if (entry.type === 'alem') { hkModalTitle.textContent = d.shuhra || d.name; hkDetailBody.innerHTML = hkRenderAlem(d); }
    else if (entry.type === 'book') { hkModalTitle.textContent = d.name; hkDetailBody.innerHTML = hkRenderBook(d); }
    else if (entry.type === 'topic') { hkModalTitle.textContent = d.name; hkDetailBody.innerHTML = hkRenderTopic(d); }
    if (entry.type !== 'tree' && entry.savedScrollTop) {
        hkDetailBody.scrollTop = entry.savedScrollTop;
        entry.savedScrollTop = null;   // consume-once — see hkPushDetail
    }
    else if (entry.type === 'tree') {
        hkModalTitle.textContent = 'شجرة الإسناد';
        // Capture scroll position BEFORE wiping the old container below —
        // this is the actual fix. hkMountTree's own scrollTop capture was
        // reading from the brand-new (always-empty, scrollTop-0) div
        // created on the next line, i.e. always too late: the real
        // position was already gone by the time it looked. Reading it
        // here, from the container that's still actually on screen with
        // its real scroll offset, is what makes toggling tashkeel (or any
        // other re-render) actually preserve where the user was scrolled
        // to — in either the شجرة (tree) or جدول (table) sub-view.
        var prevTreeContainer = hkDetailBody.querySelector('.hk-tree-widget-container');
        // prevTreeContainer only exists for an in-place re-render of this
        // same still-mounted tree (tashkeel toggle, sahabi filter, تشجرة/
        // جدول switch). After navigating away and popping back, it's
        // already gone by the time we get here — fall back to the
        // stack-level position captured in hkPushDetail instead.
        var savedTreeScrollTop = prevTreeContainer ? prevTreeContainer.scrollTop : (entry.savedScrollTop || 0);
        entry.savedScrollTop = null;   // consume-once — see hkPushDetail
        hkDetailBody.innerHTML = '<div class="hk-tree-widget-container"></div>';
        hkMountTree(entry, savedTreeScrollTop);
    }
    hkApplyTashkeelToContainer(hkDetailBody);
    hkBindDetailLinks();
    hkBindLoadMore(entry);
    hkBindTreeTrigger(entry);
}

// Mounts the actual interactive tree/table widget (hk-tree.js) into the
// container just inserted above. Kept separate from renderHkDetailEntry's
// generic innerHTML-per-type pattern because renderHkTree builds its own
// DOM and event listeners directly, rather than returning an HTML string.
function hkMountTree(entry, initialScrollTop) {
    var container = hkDetailBody.querySelector('.hk-tree-widget-container');
    if (!container || typeof renderHkTree !== 'function') return;

    // First mount uses the position captured by the caller (see
    // renderHkDetailEntry) since `container` here is a fresh, always-
    // empty replacement div at that point — its own .scrollTop is
    // meaningless. Later mounts (triggered by the سحابي filter dropdown)
    // read the live container's actual current scrollTop instead, which
    // by then is a real, already-rendered, already-scrolled element.
    var firstMount = true;
    function mount() {
        var savedScrollTop = firstMount ? (initialScrollTop || 0) : container.scrollTop;
        firstMount = false;
        renderHkTree(container, entry.data, {
            onNodeClick: function(rawiId) { hkPushDetail('rawi', rawiId); },
            onSahabiFilterChange: function(sahabiId) {
                var url = '/api/hk/group/' + entry.id + '/tree' + (sahabiId ? ('?sahabi=' + sahabiId) : '');
                var stack = hkDetailStacks[hkMode];
                fetch(url)
                    .then(function(res) { return res.json(); })
                    .then(function(newData) {
                        entry.data = newData;
                        // Guard against the user having navigated away
                        // (pop/push/mode-switch) while this filter refetch
                        // was in flight — `container` would otherwise be a
                        // detached node from an innerHTML replacement that
                        // already happened in renderHkDetailEntry.
                        if (stack[stack.length - 1] === entry) mount();
                    })
                    .catch(function(err) { console.error('sahabi filter fetch failed', err); });
            },
            allSahabis: entry.allSahabis || [],
            state: entry.treeState,
            restoreScrollTop: savedScrollTop
        });
        // Runs on every (re)mount, not just the initial one — the sahabi
        // filter above re-mounts asynchronously, well after
        // renderHkDetailEntry's own tail call has already finished.
        hkApplyTashkeelToContainer(container);
    }
    mount();
}

// Delegate every [data-hk-link] element inside the current detail body to
// push a new stack entry — this is what makes narrator names, critic
// names, book names, etc. clickable throughout every detail view.
function hkBindDetailLinks() {
    hkDetailBody.querySelectorAll('[data-hk-link]').forEach(function(el) {
        el.addEventListener('click', function() {
            hkPushDetail(el.getAttribute('data-hk-type'), parseInt(el.getAttribute('data-hk-id'), 10));
        });
    });
}

// Wires the "عرض شجرة الإسناد" button on a group detail view.
function hkBindTreeTrigger() {
    hkDetailBody.querySelectorAll('[data-hk-open-tree]').forEach(function(el) {
        el.addEventListener('click', function() {
            hkPushDetail('tree', parseInt(el.getAttribute('data-hk-open-tree'), 10));
        });
    });
}

// Wires the "تحميل المزيد" button that can appear inside a detail view
// (group narrations / book hadiths / a narrator's own hadith list) — each
// re-fetches its own endpoint at the next offset, merges into entry.data,
// and re-renders the whole detail view in place.
function hkBindLoadMore(entry) {
    var btn = hkDetailBody.querySelector('[data-hk-loadmore]');
    if (!btn) return;
    var kind = btn.getAttribute('data-hk-loadmore');
    btn.addEventListener('click', function() {
        btn.textContent = 'جارٍ التحميل...';
        btn.disabled = true;
        var d = entry.data;
        // Stale-guard: only apply results and re-render if `entry` is still
        // the top of its mode's detail stack when the fetch resolves — same
        // pattern used throughout hkLoadDetail. Without this, navigating
        // away (pop/push/mode-switch) while a "تحميل المزيد" fetch is still
        // in flight would silently overwrite whatever view the user has
        // since moved to with stale data from the abandoned one.
        var stack = hkDetailStacks[hkMode];
        function stillActive() { return stack[stack.length - 1] === entry; }
        // On failure, only reset the button if it's still the one on screen
        // (stillActive() covers navigation away; the element itself may
        // also have been discarded by a re-render, in which case touching
        // it is harmless — it's just a detached node by then).
        function onLoadMoreError(err) {
            console.error('Load-more fetch failed:', err);
            if (stillActive()) {
                btn.textContent = '⚠ فشل التحميل — أعد المحاولة';
                btn.disabled = false;
            }
        }

        if (kind === 'group') {
            fetch('/api/hk/group/' + entry.id + '?offset=' + d.narrations.length)
                .then(function(res) { return res.json(); })
                .then(function(more) {
                    d.narrations = d.narrations.concat(more.narrations || []);
                    d.hasMore = !!more.hasMore;
                    if (stillActive()) renderHkDetailEntry(entry);
                })
                .catch(onLoadMoreError);
        } else if (kind === 'book') {
            fetch('/api/hk/book/' + entry.id + '?offset=' + d.hadiths.length)
                .then(function(res) { return res.json(); })
                .then(function(more) {
                    d.hadiths = d.hadiths.concat(more.hadiths || []);
                    d.hasMore = !!more.hasMore;
                    if (stillActive()) renderHkDetailEntry(entry);
                })
                .catch(onLoadMoreError);
        } else if (kind === 'rawi') {
            fetch('/api/hk/rawi/' + entry.id + '/hadiths?limit=20&offset=' + d.hadithsData.items.length)
                .then(function(res) { return res.json(); })
                .then(function(more) {
                    d.hadithsData.items = d.hadithsData.items.concat(more.hadiths || []);
                    d.hadithsData.hasMore = !!more.hasMore;
                    if (stillActive()) renderHkDetailEntry(entry);
                })
                .catch(onLoadMoreError);
        } else if (kind === 'alem') {
            fetch('/api/hk/alem/' + entry.id + '?offset=' + d.aqwal.length)
                .then(function(res) { return res.json(); })
                .then(function(more) {
                    d.aqwal = d.aqwal.concat(more.aqwal || []);
                    d.hasMore = !!more.hasMore;
                    if (stillActive()) renderHkDetailEntry(entry);
                })
                .catch(onLoadMoreError);
        } else if (kind === 'topic') {
            fetch('/api/hk/topic/' + entry.id + '?offset=' + d.narrations.length)
                .then(function(res) { return res.json(); })
                .then(function(more) {
                    d.narrations = d.narrations.concat(more.narrations || []);
                    d.hasMore = !!more.hasMore;
                    if (stillActive()) renderHkDetailEntry(entry);
                })
                .catch(onLoadMoreError);
        }
    });
}

// Chain pseudo-narrator markers (موضع انقطاع/إرسال/تعليق/إعضال, مبهم,
// غير معرف) — not real, identifiable people, so they must never render as
// a clickable rawi link. A NAME check, not an id-nullness check — id-
// nullness misses مبهم/غير معرف, which have real (stub) rawi ids.
// Matches hadith_kg.py's own BREAK_RE (group_tree): includes both the
// hamzated (إرسال) and non-hamzated (ارسال) spellings — confirmed present
// in the actual data, unlike util.js's isBreakMarker which only covers
// the hamzated form.
function hkIsBreakMarker(name) {
    return /موضع (انقطاع|ارسال|إرسال|تعليق|إعضال)|مبهم|غير معرف/.test(name || '');
}

// تعليق/تعيلق are placeholder alem rows (a generic "comment", not an
// actual critic) — confirmed against real data. Same pattern as
// hkIsBreakMarker: never render these as a clickable critic link.
function hkIsAlemPlaceholder(name) {
    return name === 'تعليق' || name === 'تعيلق';
}

function hkLink(type, id, label, extraClass) {
    if (id === null || id === undefined || id === 0) return escapeHtml(label || '');
    return '<a href="#" class="hk-link ' + (extraClass || '') + '" data-hk-link data-hk-type="' + type + '" data-hk-id="' + id + '">' + escapeHtml(label || '') + '</a>';
}

function hkRenderHadith(d) {
    var sanadsHtml = (d.sanads || []).map(function(s) {
        var chainHtml = s.chain.map(function(n) {
            if (!n.rawiId || hkIsBreakMarker(n.name)) return '<span class="hk-chain-break">⌁ ' + escapeHtml(n.name || '') + '</span>';
            var flags = (n.isBukhari ? ' <span class="hk-chain-flag" title="روى له البخاري">خ</span>' : '') +
                        (n.isMuslim ? ' <span class="hk-chain-flag" title="روى له مسلم">م</span>' : '');
            // Plain middle-dot character, not the &middot; HTML entity — the
            // sub-line text passes through escapeHtml(), which escapes the
            // "&" in any entity into literal "&amp;middot;" text instead of
            // rendering "·". A real Unicode character has no such issue.
            var sub = [n.tabaka ? 'ط' + n.tabaka : '', n.rank || ''].filter(Boolean).join(' · ');
            return '<span class="hk-chain-node-wrap">' +
                '<span class="hk-chain-node-top">' + hkLink('rawi', n.rawiId, n.name, 'hk-chain-node') + flags + '</span>' +
                (sub ? '<span class="hk-chain-node-sub">' + escapeHtml(sub) + '</span>' : '') + '</span>';
        }).join('<span class="hk-chain-arrow"> ← </span>');
        return '<div class="hk-sanad-row">' + hkHukmBadge(s.hukmNo, s.hukm) +
            (s.hukmSentence ? '<div class="hk-hukm-sentence">' + escapeHtml(s.hukmSentence) + '</div>' : '') +
            '<div class="hk-chain">' + chainHtml + '</div></div>';
    }).join('');

    return (
        '<div class="hk-detail-header">' + hkLink('book', d.bookId, d.bookName) +
        ' <span class="hk-detail-muted">#' + d.noInBook + '</span></div>' +
        '<div class="hk-badges">' + hkHukmBadge(d.hukmNo, d.hukm) + hkTypeBadge(d.type) + '</div>' +
        '<div class="hk-nass">' + escapeHtml(d.nass) + '</div>' +
        (d.groupId ? '<div class="hk-section-link">' + hkLink('group', d.groupId, 'عرض كل روايات هذا المعنى ←') + '</div>' : '') +
        '<div class="hk-section-heading">الأسانيد (' + (d.sanads ? d.sanads.length : 0) + ')</div>' +
        '<div class="hk-sanads">' + sanadsHtml + '</div>'
    );
}

// Entry point to the isnad tree ("عرض شجرة الإسناد") is HIDDEN until further notice.
// Nothing is removed: the tree code, endpoint and styles are untouched. Set to true to restore.
var HK_TREE_ENTRY_ENABLED = false;
// The badge row in meaning-group views is HIDDEN until further notice: the ruling pill (empty,
// colour from a default value), the sahaba/repeat counts (legacy source values) and the book count,
// in the group header and in group search results. Nothing removed; set to true to restore.
var HK_GROUP_BADGES_ENABLED = false;

function hkRenderGroup(d, focusHadithId) {
    var narrationsHtml = (d.narrations || []).map(function(n) {
        var isFocus = focusHadithId && n.hadithId === focusHadithId;
        return '<div class="hk-result-card search-result-item' + (isFocus ? ' hk-focus' : '') + '">' +
            '<div class="result-title">' + hkLink('book', n.bookId, n.bookName) + ' <span class="hk-detail-muted">#' + n.noInBook + '</span></div>' +
            '<div class="hk-badges">' + hkHukmBadge(n.hukmNo, n.hukm) + hkTypeBadge(n.type) + '</div>' +
            '<a href="#" class="hk-link-block" data-hk-link data-hk-type="hadith" data-hk-id="' + n.hadithId + '">' +
            escapeHtml(hkTruncate(n.taraf, 140)) + '</a></div>';
    }).join('');

    return (
        (HK_TREE_ENTRY_ENABLED ? '<button type="button" class="hk-tree-trigger-btn" data-hk-open-tree="' + d.groupId + '">عرض شجرة الإسناد</button>' : '') +
        (d.taraf ? '<div class="hk-section-heading">الطرف (اللفظ الجامع)</div><div class="hk-nass hk-taraf">' + escapeHtml(d.taraf) + '</div>' : '') +
        '<div class="hk-section-heading">نص المتن</div>' +
        '<div class="hk-nass">' + escapeHtml(d.nass) + '</div>' +
        (HK_GROUP_BADGES_ENABLED ? '<div class="hk-badges">' + hkHukmBadge(d.hukmNo) +
            '<span class="hk-badge hk-badge-muted">' + d.sahabaQty + ' صحابة</span>' +
            '<span class="hk-badge hk-badge-muted">' + d.repeatQty + ' رواية</span></div>' : '') +
        '<div class="hk-section-heading">الروايات</div>' +
        '<div class="hk-narrations-list">' + narrationsHtml + '</div>' +
        (d.hasMore ? '<button type="button" class="hk-load-more-btn" data-hk-loadmore="group">تحميل المزيد</button>' : '')
    );
}

function hkRenderRawi(d) {
    var flags = [];
    if (d.isBukhari) flags.push('روى له البخاري');
    if (d.isMuslim) flags.push('روى له مسلم');
    if (d.hasTadlis) flags.push('موصوف بالتدليس');
    if (d.hasIkhtilat) flags.push('وقع له اختلاط');
    if (d.isStub) flags.push('ترجمة ناقصة');

    var bars = function(list) {
        if (!list.length) return '<div class="hk-detail-muted">لا بيانات</div>';
        var max = Math.max.apply(null, list.map(function(x) { return x.count; }));
        return list.map(function(x) {
            var pct = Math.max(8, Math.round((x.count / max) * 100));
            return '<div class="hk-bar-row">' +
                '<div class="hk-bar-label">' + hkLink('rawi', x.rawiId, x.name) + '<span class="hk-detail-muted">' + x.count + '</span></div>' +
                '<div class="hk-bar-track"><div class="hk-bar-fill" style="width:' + pct + '%"></div></div></div>';
        }).join('');
    };

    var aqwalHtml = (d.aqwal || []).map(function(a) {
        var alemDisplay = hkIsAlemPlaceholder(a.alemName)
            ? escapeHtml(a.alemName)
            : hkLink('alem', a.alemId, a.alemName);
        return '<div class="hk-aqwal-quote"><div>' + escapeHtml(a.qawl) + '</div>' +
            '<div class="hk-detail-muted">— ' + alemDisplay + '</div></div>';
    }).join('') || '<div class="hk-detail-muted">لا توجد أقوال مسجلة</div>';

    var hd = d.hadithsData;
    var hadithsHtml, loadMoreHtml = '';
    if (!hd) {
        hadithsHtml = '<div class="hk-detail-muted">جارٍ التحميل...</div>';
    } else {
        hadithsHtml = (hd.items || []).map(function(h) {
            return '<div class="hk-result-card search-result-item">' +
                '<div class="result-title">' + hkLink('book', h.bookId, h.bookName) + ' <span class="hk-detail-muted">#' + h.noInBook + '</span></div>' +
                '<div class="hk-badges">' + hkHukmBadge(h.hukmNo, h.hukm) + '</div>' +
                '<a href="#" class="hk-link-block" data-hk-link data-hk-type="hadith" data-hk-id="' + h.hadithId + '">' +
                escapeHtml(hkTruncate(h.taraf, 140)) + '</a></div>';
        }).join('') || '<div class="hk-detail-muted">لا توجد روايات</div>';
        if (hd.hasMore) loadMoreHtml = '<button type="button" class="hk-load-more-btn" data-hk-loadmore="rawi">تحميل المزيد</button>';
    }

    return (
        '<div class="hk-detail-header">' + escapeHtml(d.nickname || '') +
            '<span class="hk-detail-muted"> ' + escapeHtml(d.name || '') + '</span></div>' +
        '<div class="hk-badges">' + (d.rank ? hkHukmBadge(0, d.rank) : '') +
            flags.map(function(f) { return '<span class="hk-badge hk-badge-muted">' + escapeHtml(f) + '</span>'; }).join('') + '</div>' +
        '<div class="hk-bio-row">' +
            '<span class="hk-detail-muted">الطبقة:</span> ' + (d.tabaka || '—') +
            (d.birthYear ? ' &middot; <span class="hk-detail-muted">الميلاد:</span> ' + escapeHtml(String(d.birthYear)) : '') +
            ' &middot; <span class="hk-detail-muted">الوفاة:</span> ' + escapeHtml(String(d.deathYear || '—')) +
            (d.deathPlace ? ' &middot; <span class="hk-detail-muted">مكان الوفاة:</span> ' + escapeHtml(d.deathPlace) : '') +
            (d.ageRaw ? ' &middot; <span class="hk-detail-muted">العمر:</span> ' + escapeHtml(d.ageRaw) : '') +
            (d.profession ? ' &middot; <span class="hk-detail-muted">المهنة:</span> ' + escapeHtml(d.profession) : '') +
            (d.nasab ? ' &middot; <span class="hk-detail-muted">النسب:</span> ' + escapeHtml(d.nasab) : '') +
            (d.iqama ? ' &middot; <span class="hk-detail-muted">الإقامة:</span> ' + escapeHtml(d.iqama) : '') +
        '</div>' +
        '<div class="hk-stats-row">' + d.chainCount + ' إسناد &middot; ' + d.hadithCount + ' حديث</div>' +
        '<div class="hk-network-grid">' +
            '<div><div class="hk-section-heading">شيوخه</div>' + bars(d.teachers) + '</div>' +
            '<div><div class="hk-section-heading">تلاميذه</div>' + bars(d.students) + '</div>' +
        '</div>' +
        '<div class="hk-section-heading">أقوال النقّاد فيه</div>' +
        '<div class="hk-aqwal-list">' + aqwalHtml + '</div>' +
        '<div class="hk-section-heading">من مروياته</div>' +
        '<div class="hk-narrations-list">' + hadithsHtml + '</div>' +
        loadMoreHtml
    );
}

function hkRenderAlem(d) {
    var aqwalHtml = (d.aqwal || []).map(function(a) {
        return '<div class="hk-aqwal-quote"><div>' + escapeHtml(a.qawl) + '</div>' +
            '<div class="hk-detail-muted">عن ' + hkLink('rawi', a.rawiId, a.rawiName) + '</div></div>';
    }).join('') || '<div class="hk-detail-muted">لا توجد أقوال مسجلة</div>';

    return (
        (function() {
            var headerParts = [];
            if (d.shuhra) headerParts.push(escapeHtml(d.shuhra));
            if (d.name) headerParts.push('<span class="hk-detail-muted">' + escapeHtml(d.name) + '</span>');
            if (d.nickname) headerParts.push('<span class="hk-detail-muted">' + escapeHtml(d.nickname) + '</span>');
            if (d.laqab) headerParts.push('<span class="hk-detail-muted">' + escapeHtml(d.laqab) + '</span>');
            return '<div class="hk-detail-header">' + headerParts.join(' &middot; ') + '</div>';
        })() +
        '<div class="hk-bio-row"><span class="hk-detail-muted">الطبقة:</span> ' + (d.tabaka || '—') +
            ' &middot; <span class="hk-detail-muted">الوفاة:</span> ' + (d.deathYear || '—') +
            (d.rank ? ' &middot; <span class="hk-detail-muted">الرتبة:</span> ' + escapeHtml(d.rank) : '') + '</div>' +
        (d.notes ? '<div class="hk-bio-row"><span class="hk-detail-muted">ملاحظات:</span> ' + escapeHtml(d.notes) + '</div>' : '') +
        '<div class="hk-section-heading">أقواله (' + d.aqwalQty + ')</div>' +
        '<div class="hk-aqwal-list">' + aqwalHtml + '</div>' +
        (d.hasMore ? '<button type="button" class="hk-load-more-btn" data-hk-loadmore="alem">تحميل المزيد</button>' : '')
    );
}

function hkRenderBook(d) {
    var hadithsHtml = (d.hadiths || []).map(function(h) {
        return '<div class="hk-result-card search-result-item">' +
            '<div class="hk-badges">' + hkHukmBadge(h.hukmNo, h.hukm) + '<span class="hk-badge hk-badge-muted">#' + h.noInBook + '</span></div>' +
            '<a href="#" class="hk-link-block" data-hk-link data-hk-type="hadith" data-hk-id="' + h.hadithId + '">' +
            escapeHtml(hkTruncate(h.taraf, 140)) + '</a></div>';
    }).join('');

    return (
        '<div class="hk-detail-header">' + escapeHtml(d.name) + '</div>' +
        '<div class="hk-detail-muted">' + escapeHtml(d.authorName || '') + (d.authorDeathYear ? ' (ت ' + d.authorDeathYear + ')' : '') + '</div>' +
        '<div class="hk-bio-row">' + escapeHtml(d.tasnif || '') + ' &middot; ' + d.hadithQty + ' حديث</div>' +
        '<div class="hk-section-heading">الأحاديث</div>' +
        '<div class="hk-narrations-list">' + hadithsHtml + '</div>' +
        (d.hasMore ? '<button type="button" class="hk-load-more-btn" data-hk-loadmore="book">تحميل المزيد</button>' : '')
    );
}

function hkRenderTopic(d) {
    var childrenHtml = (d.children || []).map(function(t) {
        return '<div class="hk-result-card search-result-item">' + hkLink('topic', t.topicId, t.name, 'hk-link-block') + '</div>';
    }).join('');
    var narrationsHtml = (d.narrations || []).map(function(n) {
        return '<div class="hk-result-card search-result-item">' +
            '<div class="result-title">' + hkLink('book', n.bookId, n.bookName) + '</div>' +
            hkHukmBadge(0, n.hukm) +
            '<a href="#" class="hk-link-block" data-hk-link data-hk-type="hadith" data-hk-id="' + n.hadithId + '">' +
            escapeHtml(hkTruncate(n.taraf, 140)) + '</a></div>';
    }).join('');

    return (
        '<div class="hk-detail-header">' + escapeHtml(d.name) + '</div>' +
        (childrenHtml ? '<div class="hk-section-heading">مواضيع فرعية</div><div class="hk-narrations-list">' + childrenHtml + '</div>' : '') +
        (d.group ? '<div class="hk-section-heading">الأحاديث</div><div class="hk-narrations-list">' + narrationsHtml + '</div>' +
            (d.hasMore ? '<button type="button" class="hk-load-more-btn" data-hk-loadmore="topic">تحميل المزيد</button>' : '') : '')
    );
}


// ── Tab open/close notice ────────────────────────────────────────────
// Tells the server when this tab opens/closes, so it can stop itself
// ~10 s after the LAST tab closes (see /api/tab/* in app.py).
(function () {
    var tabId = Math.random().toString(36).slice(2) + Date.now().toString(36);
    function tell(url) {
        try {
            if (navigator.sendBeacon) {
                navigator.sendBeacon(url, new Blob([JSON.stringify({ id: tabId })],
                                                   { type: 'application/json' }));
            }
        } catch (e) {}
    }
    tell('/api/tab/open');
    window.addEventListener('pagehide', function () { tell('/api/tab/close'); });
    window.addEventListener('pageshow', function (e) { if (e.persisted) tell('/api/tab/open'); });
})();
