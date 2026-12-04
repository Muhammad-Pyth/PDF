// ═══════════════════════════════════════════════════════════════
//  tabs.js — reader tab state
// ═══════════════════════════════════════════════════════════════
// Lets the reader hold more than one open book at once, browser-tab
// style: each tab keeps its own book, rendered slides, TOC structure,
// scroll position, PDF split-view state, and focus-mode state, fully
// independent of every other tab (see switchActiveTabDOM in app.js,
// which enforces "each tab behaves exactly like the only reader pane").
//
// A single open book shows no tab strip at all -- the strip only
// renders once a 2nd tab is intentionally opened (see hasMultipleTabs/
// renderTabStrip below). New tabs are opened via Ctrl/Cmd+click on a
// book/heading (see isNewTabClick/attachOpenTrigger in app.js); there's
// no icon-based trigger.
//
// This file owns the `tabs` array and `activeTabIndex`, plus the
// globals-to-active-tab compat shims (see "Compat shims" below) that
// let app.js's many pre-existing call sites (currentBookId,
// currentSlidesData, etc.) keep working unmodified by transparently
// reading/writing whichever tab is currently active.
//
// Loaded BEFORE app.js in index.html -- see index.html's own comment
// on that script tag for why the order matters here specifically.

// ── Tab object shape ──
// {
//   type: 'library'|'scanned',          // what this tab shows. 'library' = an HTML book of library.db (slides in
//     #book-content); 'scanned' = a scanned PDF document from the OCR database (the PDF viewer in
//     #scanned-view). For a scanned tab `bookId` holds the document's reserved OCR id (id_base + books.id,
//     see ocr_search_bp.to_ocr_id), so tabs, the read log, bookmarks and the Ask scope never collide with
//     library ids. A scanned tab never has slidesData/bookStructure/PDF split view.
//   bookId: number|null,
//   slidesData: [{number, html}],       // was currentSlidesData
//   bookStructure: [],                  // was currentBookStructure
//   scrollPos: {slideNumber, offset} | null,  // reader scroll anchor for this tab (see getCurrentTopSlideInfo/restoreScrollOffset in app.js)
//   pdfPaneActive: boolean,
//   pdfLinked: boolean,
//   pdfLastKnownPage: number|null,
//   pdfPaneState: {scrollTop, zoom} | null,  // reserved: finer PDF-viewer
//     state beyond page number (not yet wired -- pdfLastKnownPage above
//     already restores which page; see switchActiveTabDOM in app.js)
//   focusState: {pane: 'main'|'cat', bookId, bookTitle} | null,  // per-tab focus-mode snapshot; see restoreFocusStateForTab in app.js
//   treeState: {root, curtainOpen, main, cat} | null,  // per-tab sidebar
//     state -- the tab's own copy of "everything the two trees and the
//     categories curtain look like". Each tab behaves as if it were the
//     entire app, so ALL of this is saved per tab, restored on a tab
//     switch, and persisted across sessions:
//       root        'main'|'cat'  which tree this tab's book was opened
//                                 from (its "home" pane)
//       curtainOpen boolean       categories curtain extended/collapsed
//       main        snapshot|null #book-tree: expanded books/groups,
//                                 highlighted node + TOC heading, scroll
//       cat         snapshot|null #cat-tree: same, kept even while the
//                                 curtain is collapsed, so re-extending
//                                 it shows the same tree as before
//     Snapshots are captureTreeState's own shape (see app.js). A tab's
//     treeState dies with the tab (closeTab splices it out), so a tab
//     opened later starts fresh. Older builds stored {root, snapshot};
//     app.js's normalizeTreeState migrates that shape on the fly.
//     See captureActiveTabState/restoreActiveTabTreeState in app.js.
//   --- scanned tabs only (ignored for type 'library') ---
//   ocrPdfPage: number|null,            // 1-based PDF page the viewer is on. Always a PDF page, NEVER a printed
//     page: printed numbers are only ever derived from it (structure.pages) for display and search.
//   ocrZoom: number,                    // zoom multiplier on the fit-width size (1 = fit width)
//   ocrOffset: number,                  // how far down the current PDF page the view's top edge sits (0..0.99, fraction of the page height); restores the exact scroll spot
//   ocrTextPanel: boolean,              // machine-extracted text side panel open (off by default)
//   ocrHighlight: boolean,              // highlight the searched words on the page (on by default)
//   ocrQuery: string|null,              // the search query to highlight, as typed ("quotes" = exact phrase)
//   ocrGone: boolean,                   // runtime only (never persisted): the scanned document is no longer in the OCR DB
//   title: string|null,                 // book title, shown truncated in the tab strip (see renderTabStrip below)
//   sidebarSearchText: string,          // this tab's #sidebar-search-input text (see setupSidebarSearch in app.js).
//     The sidebar search never touches tree expansion/highlight, so it needs no pre-filter snapshot -- just the
//     text, reapplied on tab switch.
//   tocFilterText: string,              // this tab's #toc-search-input text (see setupTOCSearch/filterTOCBySearch
//     in app.js), filtering #book-tree's already-rendered nodes.
//   tocPreFilterTreeState: object|null, // captureTreeState(bookTree) snapshot frozen the moment tocFilterText went
//     from empty to non-empty -- i.e. the tab's real (unfiltered) tree, expansions and scroll included. Clearing the
//     TOC filter restores exactly this rather than leaving nodes however the filter happened to force them open.
//     Cleared back to null once consumed by a clear. Deliberately NOT persisted across reload (see saveTabsToServer/
//     restoreTabsFromServer in app.js) -- restoreActiveTabTreeState's own ts.main already holds the tab's real
//     tree, so app.js re-derives this snapshot from that on first reapply after a reload instead.
//   catFilterText: string,              // this tab's #cat-search-input text (see setupCatSearch/filterCatTree in
//     app.js), filtering #cat-tree. Clearing it stays as it always has -- everything collapses -- so unlike the TOC
//     filter this needs no pre-filter snapshot of its own.
//   renderToken: number                 // was the global renderToken -- see its own comment below
// }

function makeEmptyTab() {
    return {
        type: 'library',
        bookId: null,
        slidesData: [],
        bookStructure: [],
        scrollPos: null,
        pdfPaneActive: false,
        pdfLinked: false,
        pdfLastKnownPage: null,
        pdfPaneState: null,
        focusState: null,
        treeState: null,
        ocrPdfPage: null,
        ocrZoom: 1,
        ocrOffset: 0,
        ocrTextPanel: false,
        ocrHighlight: true,
        ocrQuery: null,
        ocrGone: false,
        title: null,
        sidebarSearchText: '',
        tocFilterText: '',
        tocPreFilterTreeState: null,
        catFilterText: '',
        // was the global renderToken -- must be per-tab: with lazy-loaded
        // tabs, two tabs can have in-flight loads at once, and a single
        // shared counter would let tab B's load spuriously cancel tab A's
        // still-loading content. See defineGlobalTabShims below.
        renderToken: 0
    };
}

var tabs = [makeEmptyTab()];
var activeTabIndex = 0;

function getActiveTab() {
    return tabs[activeTabIndex];
}

// A scanned-PDF document tab (see the `type` note in the tab shape above).
function isScannedTab(tab) {
    return !!tab && tab.type === 'scanned';
}

// ── Accessors replacing the old globals ──
// Each old global becomes a get/set pair. app.js keeps calling these by
// the same short names via the var-shadowing removed below (see the
// "compat" section at the bottom) so existing call sites don't all need
// to change in this step.

function getCurrentBookId() { return getActiveTab().bookId; }
function setCurrentBookId(v) { getActiveTab().bookId = v; }

function getCurrentSlidesData() { return getActiveTab().slidesData; }
function setCurrentSlidesData(v) { getActiveTab().slidesData = v; }

function getCurrentBookStructure() { return getActiveTab().bookStructure; }
function setCurrentBookStructure(v) { getActiveTab().bookStructure = v; }

function getPdfPaneActive() { return getActiveTab().pdfPaneActive; }
function setPdfPaneActive(v) { getActiveTab().pdfPaneActive = v; }

function getPdfLinked() { return getActiveTab().pdfLinked; }
function setPdfLinked(v) { getActiveTab().pdfLinked = v; }

function getPdfLastKnownPage() { return getActiveTab().pdfLastKnownPage; }
function setPdfLastKnownPage(v) { getActiveTab().pdfLastKnownPage = v; }

function getRenderToken() { return getActiveTab().renderToken; }
function setRenderToken(v) { getActiveTab().renderToken = v; }

// ── Tab lifecycle ──
// openNewTab: pushes a fresh empty tab, makes it active, returns its
// index. Content loading is the caller's job (openBook in app.js calls
// loadBookContent right after) -- this function only manages the `tabs`
// array + `activeTabIndex` and the strip UI, never touches
// currentSlidesData/currentBookStructure/etc. itself (those accessors
// already follow activeTabIndex automatically via getActiveTab()).
function openNewTab() {
    // Snapshot the OUTGOING tab (reader scroll + both trees + curtain)
    // before the new tab becomes active. switchToTab already did this for
    // a plain switch, but opening a new tab flips activeTabIndex directly
    // and used to skip it -- so the tab being left kept whatever stale
    // (or empty) snapshot an earlier save happened to leave behind, and
    // its highlight/expansion state was lost on the way back.
    if (typeof captureActiveTabState === 'function') captureActiveTabState();
    tabs.push(makeEmptyTab());
    activeTabIndex = tabs.length - 1;
    renderTabStrip();
    return activeTabIndex;
}

// switchToTab: makes an existing tab active. Per the "each tab behaves
// like the only reader pane" rule, this must fully restore that tab's
// reading state -- scroll position, PDF pane, focus mode, tree
// highlight -- not just swap which slidesData is rendered. The actual
// DOM restore (re-rendering slides, scrolling, re-syncing #book-tree/
// #cat-tree) is done by app.js's switchActiveTabDOM, which callers here
// invoke right after this function flips activeTabIndex (see the tab
// strip's click handler below). Kept split this way so tabs.js stays
// DOM-agnostic (matches the rest of this file).
function switchToTab(index) {
    if (index < 0 || index >= tabs.length || index === activeTabIndex) return false;
    // Capture the OUTGOING tab's state (reader scroll + tree/curtain
    // state) before activeTabIndex moves on -- captureActiveTabState
    // (app.js) reads getActiveTab(), which still points at the tab being
    // left as long as this runs first. Guarded the same way
    // switchActiveTabDOM already is below, since tabs.js loads before
    // app.js defines this.
    if (typeof captureActiveTabState === 'function') captureActiveTabState();
    activeTabIndex = index;
    renderTabStrip();
    return true;
}

// closeTab: removes a tab. If it was the active one, falls back to the
// adjacent tab (prefer the one to its left/lower-index, browser-tab
// convention) -- caller (app.js) must follow up by restoring that
// newly-active tab's DOM state, same as switchToTab. Returns the new
// activeTabIndex, or null if this closed the last tab (caller should
// leave the single remaining reader as-is, nothing to switch to).
function closeTab(index) {
    if (index < 0 || index >= tabs.length) return null;
    if (tabs.length === 1) return null; // never close the last tab -- always at least one
    var wasActive = (index === activeTabIndex);
    tabs.splice(index, 1);
    if (wasActive) {
        activeTabIndex = Math.max(0, index - 1);
    } else if (index < activeTabIndex) {
        activeTabIndex -= 1; // shift to track the same tab that was already active
    }
    renderTabStrip();
    return activeTabIndex;
}

// hasMultipleTabs: strip only renders once a 2nd tab intentionally
// opens (team decision -- single tab means no visible tabs UI at all).
function hasMultipleTabs() {
    return tabs.length > 1;
}

// ── Tab strip rendering ──
// #tab-strip lives in index.html inside #content-area, sticky-positioned
// above #content-row (which wraps #pdf-pane + #reader together) -- team
// decision: spans the content area, not the full window width, since
// tabs represent reader content, not sidebar/browse state. See
// index.html's #content-area comment for the full layout rationale.
// Hidden entirely while tabs.length === 1.
//
// Label truncation: CSS handles the actual ellipsis (max-width +
// text-overflow), this just sets the full title as both text content
// and the `title` attribute (native tooltip) -- team decision: never
// show the full title in the tab itself, especially for long titles.
var TAB_LABEL_FALLBACK = 'كتاب'; // shown before a lazy-loaded tab's title is known
var TAB_LABEL_FALLBACK_SCANNED = 'وثيقة ممسوحة';

function renderTabStrip() {
    var strip = document.getElementById('tab-strip');
    if (!strip) return; // not in the DOM yet on an older index.html -- fail quiet, not fatal
    strip.innerHTML = '';
    strip.classList.toggle('hidden', !hasMultipleTabs());
    if (!hasMultipleTabs()) return;

    tabs.forEach(function(tab, idx) {
        var tabEl = document.createElement('div');
        tabEl.className = 'reader-tab' + (idx === activeTabIndex ? ' active' : '') + (isScannedTab(tab) ? ' reader-tab-scanned' : '') + (tab.ocrGone ? ' reader-tab-gone' : '');
        tabEl.dataset.tabIndex = idx;

        var label = document.createElement('span');
        label.className = 'reader-tab-label';
        var titleText = tab.title || (isScannedTab(tab) ? TAB_LABEL_FALLBACK_SCANNED : TAB_LABEL_FALLBACK);
        if (tab.ocrGone) titleText = '⚠ ' + titleText;
        label.textContent = titleText;
        label.title = titleText + (tab.ocrGone ? ' — الوثيقة لم تعد موجودة في قاعدة المستندات الممسوحة' : ''); // native tooltip shows the full title on hover
        tabEl.appendChild(label);

        var closeBtn = document.createElement('button');
        closeBtn.className = 'reader-tab-close';
        closeBtn.type = 'button';
        closeBtn.title = 'إغلاق';
        closeBtn.textContent = '×';
        closeBtn.addEventListener('click', function(e) {
            e.stopPropagation();
            var wasActiveBeforeClose = (idx === activeTabIndex);
            var newIndex = closeTab(idx);
            // Only re-run the DOM restore if the ACTIVE tab actually
            // changed as a result of this close (i.e. the closed tab was
            // the active one). Closing a background tab still returns a
            // valid newIndex (same tab that was already active, just at
            // a possibly-shifted array index) -- calling
            // switchActiveTabDOM in that case would needlessly
            // re-render already-visible content and cycle the PDF pane
            // (unload+reload) for no reason.
            if (newIndex !== null && wasActiveBeforeClose && typeof switchActiveTabDOM === 'function') {
                switchActiveTabDOM(newIndex);
            } else if (newIndex !== null && typeof saveTabsToServer === 'function') {
                // Active tab didn't change, but the tab LIST did (one
                // fewer tab) -- still worth persisting so a reload
                // reflects the closed tab being gone.
                saveTabsToServer();
            }
        });
        tabEl.appendChild(closeBtn);

        tabEl.addEventListener('click', function() {
            if (idx === activeTabIndex) return;
            if (switchToTab(idx) && typeof switchActiveTabDOM === 'function') {
                switchActiveTabDOM(idx);
            }
        });

        strip.appendChild(tabEl);
    });
}

// ── Compat shims ──
// app.js has many call sites that read/write currentBookId,
// currentSlidesData, currentBookStructure, pdfPaneActive, pdfLinked,
// pdfLastKnownPage, and renderToken as plain variables (e.g.
// `currentBookId = session.bookId;`, `if (currentBookId === bookId)`).
// Rather than rewriting every one of those call sites to call explicit
// getters/setters (higher review risk for a change this size), these
// defineProperty shims make the same identifiers transparently proxy to
// getActiveTab() below. app.js must NOT declare its own `var
// currentBookId = ...;` etc. for any of these seven names -- a plain var
// would shadow/conflict with a defineProperty on the same global object.
// This file must load BEFORE app.js.
//
// Because every one of those call sites already goes through
// getActiveTab() indirectly via these shims, switching tabs (see
// switchToTab above) only ever needs to update activeTabIndex --
// getActiveTab() then automatically points every one of them at the
// newly-active tab's data, with no per-call-site changes needed.
(function defineGlobalTabShims() {
    Object.defineProperty(window, 'currentBookId', {
        get: getCurrentBookId, set: setCurrentBookId, configurable: true
    });
    Object.defineProperty(window, 'currentSlidesData', {
        get: getCurrentSlidesData, set: setCurrentSlidesData, configurable: true
    });
    Object.defineProperty(window, 'currentBookStructure', {
        get: getCurrentBookStructure, set: setCurrentBookStructure, configurable: true
    });
    Object.defineProperty(window, 'pdfPaneActive', {
        get: getPdfPaneActive, set: setPdfPaneActive, configurable: true
    });
    Object.defineProperty(window, 'pdfLinked', {
        get: getPdfLinked, set: setPdfLinked, configurable: true
    });
    Object.defineProperty(window, 'pdfLastKnownPage', {
        get: getPdfLastKnownPage, set: setPdfLastKnownPage, configurable: true
    });
    Object.defineProperty(window, 'renderToken', {
        get: getRenderToken, set: setRenderToken, configurable: true
    });
})();
