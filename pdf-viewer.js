// ── PDF pane controller, built on PDF.js ──
// Wraps pdfjs-dist (vendored at static/vendor/pdfjs/, version 3.11.174 --
// the last release still shipping a classic <script>-loadable pdf.min.js/
// pdf.worker.min.js pair rather than 4.x+'s ES-module-only .mjs build,
// matching how every other script in this app is loaded).
//
// REUSABLE: everything below lives in createPane(opts), a factory returning
// one independent viewer bound to one scrollable container element. Two are
// created in this app:
//   - PdfPane (the default export, created at the bottom of this file): the
//     original linked-PDF split-view pane (#pdf-pane-viewer), unchanged in
//     behavior -- it reads /api/books/<id>/pdf_meta + pdf_range.
//   - the scanned-document reader (app.js, setupScannedReader): the same
//     engine in the main reader area (#scanned-viewer), reading
//     /api/ocr/books/<id>/pdf_meta + pdf_range, with fit-width/zoom, a
//     highlight overlay and a current-page callback. Those extras are all
//     opt-in through the options below, so the legacy pane never sees them.
//
// OPTIONS (all optional except containerId):
//   containerId     id of the scrollable frame (owns the native scrollbar)
//   contentId       id given to the inner wrapper this file creates
//   pageLabelId     element receiving formatLabel(page, total)
//   jumpInputId / jumpBtnId   built-in jump box (page-number only); omit it
//                   when the host wires its own (the scanned toolbar does)
//   rangeChunkSize  bytes per pdf_range request (default: pdf.js's 65536); big image-only scans load much
//                   faster with ~1 MB because there are far fewer round trips
//   baseUrl(id)     URL prefix whose /pdf_meta and /pdf_range serve the file
//   formatLabel(page, total)  label text (default: 'صفحة N من M')
//   onPageChange(page, total) fired whenever the current page changes
//   onZoomChange(mult, fit)   fired whenever the zoom changes
//   arrowKeysStepPages        true (default): arrows/PageUp/PageDown step one
//                   page; false: arrows scroll natively, only PageUp/PageDown
//                   step pages
//   sidePadding     px kept free on each side at fit-width (default 0)
//   observeResize   re-fit the pages when the container's width changes
//
// RENDERING MODEL: continuous multi-page scroll, like a normal desktop
// PDF reader -- NOT one page redrawn per request. The container holds one
// fixed-height placeholder <div> per page (sized from page 1's own PDF.js
// viewport, see buildPlaceholders), stacked top to bottom. This makes the
// container's total scrollable height correct from the very first paint, so:
//   - Natural mouse-wheel / scrollbar / keyboard scrolling flows
//     continuously across page boundaries, no per-tick page-jump logic.
//   - goToPage(n) can jump straight to page n's correct position even
//     across a long, unrendered distance by scrolling to that
//     placeholder's known offset immediately -- the actual canvas for that
//     page (and its near neighbors) is then rendered lazily, exactly as if
//     the user had scrolled there normally.
//   - Actual canvas rendering only happens for placeholders near the
//     visible viewport (IntersectionObserver, a small margin on each
//     side), so a hundreds-of-pages scan never renders more than a
//     handful of pages into memory at once regardless of how far the
//     user has scrolled in total.
//
// SYNC DIRECTION stays one-way for the split-view pane, exactly as
// originally scoped: the text pane's scroll drives goToPage() (see
// syncPdfToSlide() in app.js); the PDF pane's own internal scroll never
// moves the text pane. currentPageNum (tracked from the pane's own scroll
// position via the zero-margin IntersectionObserver) feeds the page label,
// nextPage()/prevPage() and -- new -- the optional onPageChange callback,
// through which the scanned reader tells the OCR panel's TOC where it is.
//
// isEvalSupported is explicitly forced false below: pdfjs-dist 3.11.174
// has a known arbitrary-code-injection vulnerability in its font loader
// that only triggers when isEvalSupported's (on-by-default) eval() path
// is reachable. Disabling it avoids that code path entirely without
// needing 4.2.67+ (which dropped the classic-script build this app's
// architecture depends on).
var PdfPane = (function() {
    'use strict';

    var ZOOM_MIN = 0.5;
    var ZOOM_MAX = 4;

    function createPane(opts) {
        opts = opts || {};
        var baseUrlFor = opts.baseUrl || function(id) { return '/api/books/' + id; };
        var formatLabel = opts.formatLabel || function(page, total) { return 'صفحة ' + page + ' من ' + total; };
        var arrowKeysStepPages = opts.arrowKeysStepPages !== false;
        var sidePadding = opts.sidePadding || 0;

        var pdfDoc = null;         // current PDFDocumentProxy, or null if nothing loaded
        var currentPath = null;    // this document's base URL, for cache-avoidance / supersede checks
        var currentId = null;      // the id passed to load(), handed to the highlight provider
        var container = null;      // the scrollable frame itself, which owns the native scrollbar
        var content = null;        // inner wrapper holding the actual page placeholders,
                                   // created on first use -- see ensureConfigured(). The
                                   // grab/grabbing cursor and its mousedown listener live
                                   // on THIS element, not on the container, so hovering
                                   // the native scrollbar (part of the container's own
                                   // box, not content's) never shows the grab cursor --
                                   // a browser's native scrollbar has no CSS-only way to
                                   // be excluded from an ancestor's `cursor` styling, so
                                   // this has to be structural rather than a CSS tweak.
        var pageLabel = null;
        var controlsWired = false; // guards against attaching keyboard/jumpbox listeners twice
        var currentPageNum = null; // page nearest the viewport's top, per the IntersectionObserver below

        // One entry per page, index 0 = page 1. Each holds the placeholder
        // <div>, its PDF.js viewport (for render-time scale), and whatever
        // render state it's in -- so a page already rendered isn't redrawn
        // every time it re-enters the viewport, and an in-flight render
        // isn't started twice for the same page.
        var pageEntries = [];
        var rangeLoadError = null; // set when range retries are exhausted while the document is still loading
        var pageObserver = null;   // IntersectionObserver driving lazy rendering (loose margin)
        var labelObserver = null;  // separate IntersectionObserver driving currentPageNum (zero margin)
        var visible = {};          // pageNum -> true while it genuinely overlaps the viewport
        var baseSize = null;       // page 1's unscaled {w, h}: the estimate for every unrendered page

        var zoomMult = 1;          // multiplier on the fit-width size (1 = fit width)
        var layoutGen = 0;         // bumped by every relayout/unload: drops stale in-flight renders
        var relayoutTimer = null;
        var resizeObs = null;
        var lastContainerWidth = 0;

        var highlightProvider = null;   // (id, pageNum) -> Promise<[[x0,y0,x1,y1], ...]> fractions of the page
        var highlightsOn = true;
        var hlGen = 0;                  // bumped when the query changes: drops stale highlight fetches
        var pendingReveal = null;       // {page, t}: scroll the first highlight of that page into view once drawn

        function ensureConfigured() {
            if (!container) container = document.getElementById(opts.containerId);
            if (!content && container) {
                // Created once and left in place across documents --
                // buildPlaceholders() below clears and repopulates it.
                content = document.createElement('div');
                content.id = opts.contentId || (opts.containerId + '-content');
                container.appendChild(content);
            }
            if (!pageLabel && opts.pageLabelId) pageLabel = document.getElementById(opts.pageLabelId);
            if (window.pdfjsLib && !window.pdfjsLib.GlobalWorkerOptions.workerSrc) {
                // Path matches the <script> tag's own static/vendor/pdfjs/
                // location -- see index.html -- so the worker is found
                // regardless of which page/route served this HTML.
                var scripts = document.getElementsByTagName('script');
                var pdfMinScript = null;
                for (var i = 0; i < scripts.length; i++) {
                    if (scripts[i].src.indexOf('/vendor/pdfjs/pdf.min.js') !== -1) {
                        pdfMinScript = scripts[i].src;
                        break;
                    }
                }
                var workerSrc = pdfMinScript
                    ? pdfMinScript.replace('pdf.min.js', 'pdf.worker.min.js')
                    : '/static/vendor/pdfjs/pdf.worker.min.js'; // fallback guess
                window.pdfjsLib.GlobalWorkerOptions.workerSrc = workerSrc;
            }
            setupControls();
        }

        function setupControls() {
            if (controlsWired) return;
            if (!container || !content) return;
            controlsWired = true;

            // Click-hold-drag-to-scroll, exactly like grabbing a real
            // document and sliding it (or the same gesture in Google Maps).
            // Cursor switches to grab/grabbing via the .pdf-pane-grabbing
            // class (see style.css) only while actually held, so the hand
            // cursor is never shown without the drag behavior behind it.
            // Both axes: a zoomed-in page is wider than the frame.
            var isDragging = false;
            var dragStartY = 0, dragStartX = 0;
            var scrollStartTop = 0, scrollStartLeft = 0;

            content.addEventListener('mousedown', function(e) {
                if (e.button !== 0) return; // primary button only
                isDragging = true;
                dragStartY = e.clientY;
                dragStartX = e.clientX;
                scrollStartTop = container.scrollTop;
                scrollStartLeft = container.scrollLeft;
                content.classList.add('pdf-pane-grabbing');
                e.preventDefault(); // avoids native text/image selection while dragging
                if (container.focus) container.focus();
            });

            // Listen on `window`, not the container: if the mouse moves fast
            // enough to leave the pane mid-drag, a container-only listener
            // would stop tracking movement, making the drag feel like it
            // "lets go" early. mouseup is on window for the same reason.
            window.addEventListener('mousemove', function(e) {
                if (!isDragging) return;
                container.scrollTop = scrollStartTop - (e.clientY - dragStartY);
                container.scrollLeft = scrollStartLeft - (e.clientX - dragStartX);
            });

            window.addEventListener('mouseup', function() {
                if (!isDragging) return;
                isDragging = false;
                content.classList.remove('pdf-pane-grabbing');
            });

            // Page keys step one page via scrollIntoView, riding the same
            // continuous-scroll flow rather than a separate jump. Arrow
            // keys do the same unless the host asked for native scrolling.
            container.addEventListener('keydown', function(e) {
                var stepKeys = arrowKeysStepPages
                    ? (e.key === 'ArrowRight' || e.key === 'ArrowDown' || e.key === 'PageDown')
                    : (e.key === 'PageDown');
                var backKeys = arrowKeysStepPages
                    ? (e.key === 'ArrowLeft' || e.key === 'ArrowUp' || e.key === 'PageUp')
                    : (e.key === 'PageUp');
                if (stepKeys) {
                    e.preventDefault();
                    nextPage();
                } else if (backKeys) {
                    e.preventDefault();
                    prevPage();
                }
            });

            // Built-in jump-to-page box (page number only). The scanned
            // reader leaves these ids out and wires its own box, because
            // it must distinguish printed from PDF page numbers.
            var jumpInput = opts.jumpInputId ? document.getElementById(opts.jumpInputId) : null;
            var jumpBtn = opts.jumpBtnId ? document.getElementById(opts.jumpBtnId) : null;
            function doJump() {
                if (!jumpInput || !pdfDoc) return;
                var target = parseInt(window.AD ? AD.toWestern(jumpInput.value) : jumpInput.value, 10);
                if (!target || target < 1) return;
                target = Math.min(target, pdfDoc.numPages);
                goToPage(target);
                jumpInput.value = '';
                jumpInput.blur();
            }
            if (jumpInput) {
                jumpInput.addEventListener('keydown', function(e) {
                    if (e.key === 'Enter') doJump();
                });
            }
            if (jumpBtn) {
                jumpBtn.addEventListener('click', doJump);
            }

            if (opts.observeResize && typeof ResizeObserver !== 'undefined') {
                lastContainerWidth = container.clientWidth;
                resizeObs = new ResizeObserver(function() {
                    var w = container.clientWidth;
                    if (!pdfDoc || !w || Math.abs(w - lastContainerWidth) < 2) return;
                    lastContainerWidth = w;
                    scheduleRelayout();
                });
                resizeObs.observe(container);
            }
        }

        function nextPage() {
            if (!pdfDoc || currentPageNum === null) return;
            if (currentPageNum >= pdfDoc.numPages) return;
            goToPage(currentPageNum + 1);
        }

        function prevPage() {
            if (!pdfDoc || currentPageNum === null) return;
            if (currentPageNum <= 1) return;
            goToPage(currentPageNum - 1);
        }

        // Width every page is drawn at: the frame's width (less the side
        // padding) times the zoom multiplier.
        function targetWidth() {
            var w = (container.clientWidth || 800) - 2 * sidePadding;
            if (w < 100) w = 100;
            return w * zoomMult;
        }

        function sizeFor(entry) {
            var b = entry.baseSize || baseSize;
            var w = targetWidth();
            return { width: w, height: w * (b.h / b.w) };
        }

        // Builds one placeholder <div> per page WITHOUT calling getPage() for
        // every page upfront (an earlier version did this, which turned out
        // to be the actual cause of a slow open on large scanned books: each
        // getPage() call needs PDF.js to have parsed that page's location in
        // the file's own cross-reference structure, and with a custom
        // PDFDataRangeTransport -- see load() below -- that meant many small
        // range requests reaching across the ENTIRE file just to learn every
        // page's size, before a single page was ever actually drawn).
        //
        // Instead, only page 1 is fetched for real dimensions; every other
        // placeholder is sized as an ESTIMATE using page 1's own dimensions
        // (scanned books are near-universally uniform page-to-page). This
        // estimate is ONLY ever a placeholder <div>'s pixel width/height --
        // it never touches pdfDoc.numPages, page indices, or the page-label
        // text, all of which come directly from the PDF's real, exact
        // structure with no estimation involved at any point. Each
        // placeholder's size is corrected to that page's own true dimensions
        // the moment it actually renders (see renderPage()), so any
        // occasional page that isn't uniform self-corrects as the user
        // scrolls to it, without ever having misrepresented its page number.
        function buildPlaceholders() {
            content.innerHTML = '';
            pageEntries = [];
            visible = {};

            return pdfDoc.getPage(1).then(function(firstPage) {
                var vp1 = firstPage.getViewport({ scale: 1 });
                baseSize = { w: vp1.width, h: vp1.height };

                // All placeholders share page 1's estimated size, so measure ONCE and add them in a single
                // go (measuring inside the loop forced the browser to redo the layout for every page).
                var frag = document.createDocumentFragment();
                var sz = sizeFor({ baseSize: null });
                for (var i = 1; i <= pdfDoc.numPages; i++) {
                    var el = document.createElement('div');
                    el.className = 'pdf-page-placeholder';
                    el.dataset.pageNum = String(i);
                    el.style.position = 'relative'; // anchors the highlight overlay
                    frag.appendChild(el);

                    // baseSize on the entry is null until this page actually
                    // renders (then it holds its real unscaled size); until
                    // then the page-1 estimate applies.
                    var entry = {
                        el: el, baseSize: null,
                        rendered: false, rendering: false, task: null,
                        hlBoxes: null, hlDone: false, hlPending: false
                    };
                    el.style.width = sz.width + 'px';
                    el.style.height = sz.height + 'px';
                    pageEntries.push(entry);
                }
                content.appendChild(frag);

                setupPageObserver();
            });
        }

        // Drives two things off the same scroll signal:
        //   - Lazy rendering: a placeholder gets its canvas drawn once it's
        //     within `rootMargin` of the visible area, and not re-rendered
        //     after that (until a relayout invalidates it).
        //   - currentPageNum: kept as the smallest page genuinely overlapping
        //     the viewport, for the page label / next-prev / onPageChange.
        function setupPageObserver() {
            if (pageObserver) pageObserver.disconnect();
            if (labelObserver) labelObserver.disconnect();
            visible = {};

            // Lazy-render observer: loose rootMargin so pages a bit before/
            // after the visible area are already drawn by the time they
            // scroll into view (smooth scrolling) -- unrelated to and
            // deliberately kept separate from which page counts as
            // "current" (see labelObserver below). Sharing one observer for
            // both was the actual cause of the page-label flipping early,
            // mid-scroll, before a page had genuinely reached the top of the
            // viewport.
            pageObserver = new IntersectionObserver(function(entries) {
                entries.forEach(function(entry) {
                    if (entry.isIntersecting) {
                        renderPage(parseInt(entry.target.dataset.pageNum, 10));
                    }
                });
            }, {
                root: container,
                rootMargin: '400px 0px 400px 0px',
                threshold: 0.01
            });

            // Label observer: zero rootMargin, so a page only counts here
            // once it genuinely overlaps the visible viewport -- recomputed
            // fresh on every callback (correct in both scroll directions,
            // and whether the change came from manual scrolling or a
            // goToPage() jump).
            labelObserver = new IntersectionObserver(function(entries) {
                entries.forEach(function(entry) {
                    var pageNum = parseInt(entry.target.dataset.pageNum, 10);
                    visible[pageNum] = entry.isIntersecting;
                });

                var visiblePages = Object.keys(visible)
                    .filter(function(p) { return visible[p]; })
                    .map(Number);
                if (visiblePages.length > 0) {
                    var newCurrent = Math.min.apply(null, visiblePages);
                    if (newCurrent !== currentPageNum) {
                        currentPageNum = newCurrent;
                        updatePageLabel();
                    }
                }
                // Highlights are only ever fetched for pages the reader can
                // actually see (a page with no stored word boxes is OCR'd
                // on demand server-side -- not something to do for every
                // page in the lazy-render margin).
                visiblePages.forEach(maybeFetchHighlights);
            }, {
                root: container,
                rootMargin: '0px',
                threshold: 0.01
            });

            pageEntries.forEach(function(entry) {
                pageObserver.observe(entry.el);
                labelObserver.observe(entry.el);
            });
        }

        function renderPage(pageNum) {
            var entry = pageEntries[pageNum - 1];
            if (!entry || entry.rendered || entry.rendering) return;
            entry.rendering = true;
            var myGen = layoutGen;
            var myDoc = pdfDoc;
            entry.renderGen = myGen;   // a stale (pre-relayout) render must not clear a newer render's flags

            myDoc.getPage(pageNum).then(function(page) {
                if (myGen !== layoutGen) { if (entry.renderGen === myGen) entry.rendering = false; return; }
                var unscaled = page.getViewport({ scale: 1 });
                entry.baseSize = { w: unscaled.width, h: unscaled.height };
                var scale = targetWidth() / unscaled.width;
                var viewport = page.getViewport({ scale: scale > 0 ? scale : 1 });

                // Correct the placeholder from page 1's ESTIMATED size to
                // this page's own REAL size, only if they actually differ by
                // a visible amount -- avoids a pointless reflow for the
                // overwhelmingly common case of a uniformly-sized book.
                var curW = parseFloat(entry.el.style.width) || 0;
                var curH = parseFloat(entry.el.style.height) || 0;
                if (Math.abs(viewport.width - curW) > 1 || Math.abs(viewport.height - curH) > 1) {
                    entry.el.style.width = viewport.width + 'px';
                    entry.el.style.height = viewport.height + 'px';
                }

                var canvas = document.createElement('canvas');
                canvas.width = viewport.width;
                canvas.height = viewport.height;
                var ctx = canvas.getContext('2d');

                var task = page.render({ canvasContext: ctx, viewport: viewport });
                entry.task = task;
                return task.promise.then(function() {
                    if (entry.renderGen === myGen) entry.task = null;
                    if (myGen !== layoutGen) { if (entry.renderGen === myGen) entry.rendering = false; return; }
                    entry.el.innerHTML = '';
                    entry.el.appendChild(canvas);
                    entry.rendered = true;
                    entry.rendering = false;
                    if (entry.hlDone) drawHighlights(entry); else maybeFetchHighlights(pageNum);
                });
            }).catch(function(err) {
                if (entry.renderGen === myGen) {
                    entry.rendering = false;
                    entry.task = null;
                }
                if (err && err.name !== 'RenderingCancelledException') {
                    console.error('PDF render failed for page ' + pageNum + ':', err);
                }
            });
        }

        // ── Highlight overlay ──
        // The host supplies a provider returning, for one page, the boxes of
        // the searched words as fractions (0..1) of the page, top-left
        // origin. They are drawn as percentage-positioned divs inside the
        // page placeholder, so they stay glued to the page at any zoom.
        function maybeFetchHighlights(pageNum) {
            var entry = pageEntries[pageNum - 1];
            if (!entry || !entry.rendered || !highlightProvider || !highlightsOn || !visible[pageNum]) return;
            if (entry.hlDone) { drawHighlights(entry); tryReveal(entry, pageNum); return; }
            if (entry.hlPending) return;
            entry.hlPending = true;
            var myHl = hlGen;
            var p;
            try { p = Promise.resolve(highlightProvider(currentId, pageNum)); }
            catch (e) { p = Promise.reject(e); }
            p.then(function(boxes) {
                if (myHl !== hlGen) return;
                entry.hlPending = false;
                entry.hlBoxes = Array.isArray(boxes) ? boxes : [];
                entry.hlDone = true;
                drawHighlights(entry);
                tryReveal(entry, pageNum);
            }, function() {
                if (myHl !== hlGen) return;
                entry.hlPending = false;
                entry.hlDone = true;     // do not hammer a failing endpoint
                entry.hlBoxes = [];
            });
        }

        // After a jump from a search hit the page top is on screen but the matched word may be lower on the
        // page. Once that page's boxes are drawn, bring the first one into view -- unless the reader has already
        // scrolled/clicked/typed (any such input cancels the pending reveal) or the boxes took too long.
        function tryReveal(entry, pageNum) {
            if (!pendingReveal || pendingReveal.page !== pageNum) return;
            var stale = Date.now() - pendingReveal.t > 15000;
            pendingReveal = null;
            if (stale) return;
            var box = entry.el.querySelector('.pdf-hl-box');
            if (box && box.scrollIntoView) box.scrollIntoView({ block: 'center', behavior: 'auto' });
        }

        function revealHighlightOnPage(pageNum) {
            pendingReveal = { page: pageNum, t: Date.now() };
            if (container) {
                var cancel = function() { pendingReveal = null; };
                ['wheel', 'touchstart', 'mousedown', 'keydown'].forEach(function(ev) {
                    container.addEventListener(ev, cancel, { once: true, passive: true });
                });
            }
            var entry = pageEntries[pageNum - 1];
            if (entry && entry.hlDone) tryReveal(entry, pageNum);
        }

        function removeLayer(entry) {
            var old = entry.el.querySelector('.pdf-hl-layer');
            if (old) old.parentNode.removeChild(old);
        }

        function drawHighlights(entry) {
            removeLayer(entry);
            if (!entry.rendered || !entry.hlBoxes || !entry.hlBoxes.length) return;
            var layer = document.createElement('div');
            layer.className = 'pdf-hl-layer';
            entry.hlBoxes.forEach(function(b) {
                var box = document.createElement('div');
                box.className = 'pdf-hl-box';
                box.style.left = (b[0] * 100) + '%';
                box.style.top = (b[1] * 100) + '%';
                box.style.width = ((b[2] - b[0]) * 100) + '%';
                box.style.height = ((b[3] - b[1]) * 100) + '%';
                layer.appendChild(box);
            });
            entry.el.appendChild(layer);
        }

        function setHighlightProvider(fn) {
            highlightProvider = (typeof fn === 'function') ? fn : null;
            refreshHighlights();
        }

        function setHighlightsEnabled(on) {
            highlightsOn = !!on;
            if (content) content.classList.toggle('pdf-hl-hidden', !highlightsOn);
            if (highlightsOn) {
                Object.keys(visible).forEach(function(p) { if (visible[p]) maybeFetchHighlights(Number(p)); });
            }
        }

        // The query (or provider) changed: forget every page's boxes and
        // fetch again for what is on screen.
        function refreshHighlights() {
            hlGen++;
            pageEntries.forEach(function(entry) {
                entry.hlBoxes = null;
                entry.hlDone = false;
                entry.hlPending = false;
                removeLayer(entry);
            });
            if (highlightsOn) {
                Object.keys(visible).forEach(function(p) { if (visible[p]) maybeFetchHighlights(Number(p)); });
            }
        }

        function updatePageLabel() {
            if (pdfDoc && currentPageNum !== null) {
                if (pageLabel) pageLabel.textContent = formatLabel(currentPageNum, pdfDoc.numPages);
                if (opts.onPageChange) {
                    try { opts.onPageChange(currentPageNum, pdfDoc.numPages); }
                    catch (e) { console.error('onPageChange failed:', e); }
                }
            }
        }

        // Re-renders the label without a page change (the host's page-label
        // data -- e.g. printed-page numbers -- may arrive after the PDF).
        function refreshLabel() {
            if (pdfDoc && currentPageNum !== null && pageLabel) {
                pageLabel.textContent = formatLabel(currentPageNum, pdfDoc.numPages);
            }
        }

        // ── Zoom / fit-width ──
        // zoomMult 1 == fit width. The relayout is debounced so a burst of
        // zoom clicks costs one re-render, but the callback fires at once.
        function setZoom(mult) {
            mult = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, mult || 1));
            mult = Math.round(mult * 100) / 100;
            if (mult === zoomMult) return;
            zoomMult = mult;
            if (opts.onZoomChange) opts.onZoomChange(zoomMult, zoomMult === 1);
            scheduleRelayout();
        }
        function zoomBy(factor) { setZoom(zoomMult * factor); }
        function fitWidth() { setZoom(1); }
        function getZoom() { return zoomMult; }

        function scheduleRelayout() {
            if (relayoutTimer) clearTimeout(relayoutTimer);
            relayoutTimer = setTimeout(function() { relayoutTimer = null; relayout(); }, 120);
        }

        // Re-sizes every placeholder for the current frame width/zoom and
        // re-renders what is on screen, keeping the reader on the same spot
        // of the same page.
        function relayout() {
            if (!pdfDoc || !pageEntries.length || !container) return;
            if (relayoutTimer) { clearTimeout(relayoutTimer); relayoutTimer = null; }
            if (!container.clientWidth) return;        // hidden: ResizeObserver calls again once shown
            lastContainerWidth = container.clientWidth;

            var anchorPage = currentPageNum || 1;
            var anchorEntry = pageEntries[anchorPage - 1];
            var frac = 0;
            if (anchorEntry && anchorEntry.el.offsetHeight) {
                var top = anchorEntry.el.getBoundingClientRect().top - container.getBoundingClientRect().top;
                frac = -top / anchorEntry.el.offsetHeight;
            }

            layoutGen++;
            var layoutW = targetWidth();      // read the width ONCE: reading it inside the loop forced a full re-layout per page
            pageEntries.forEach(function(entry) {
                if (entry.task) { try { entry.task.cancel(); } catch (e) {} entry.task = null; }
                entry.rendered = false;
                entry.rendering = false;
                entry.el.innerHTML = '';
                var bs = entry.baseSize || baseSize;
                entry.el.style.width = layoutW + 'px';
                entry.el.style.height = (layoutW * (bs.h / bs.w)) + 'px';
                // Boxes are fractions of the page, so they stay valid; the
                // layer is simply redrawn when the page renders again.
            });

            if (anchorEntry) {
                var delta = anchorEntry.el.getBoundingClientRect().top - container.getBoundingClientRect().top;
                container.scrollTop += delta + frac * anchorEntry.el.offsetHeight;
            }
            setupPageObserver();    // new observers deliver a fresh initial callback for what is on screen
        }

        // Loads (or reloads, if a different document) the PDF for `id` via
        // range requests against <baseUrl>/pdf_range, then builds all page
        // placeholders and jumps straight to `initialPage`. Returns a
        // Promise the caller can .catch() for load failures. A missing/
        // removed linked file rejects with err.code === 'pdf_missing'
        // (and err.relink === true when the server offers a relink).
        //
        // Uses a custom PDFDataRangeTransport rather than getDocument({url})
        // or a single getDocument({data}) blob: a plain PDF-shaped byte
        // stream on the wire is exactly what a download manager (IDM and
        // similar) can intercept even for a same-page fetch(), and a single
        // big base64-in-JSON blob would force the whole file into memory at
        // once on both server and browser before pdf.js could even start.
        // With a range transport, PDF.js itself decides which small byte
        // ranges it actually needs and asks requestDataRange() for exactly
        // those -- each answered by pdf_range as a small base64-in-JSON
        // chunk, so no response is ever big/PDF-shaped enough to look like a
        // downloadable file, and memory use stays proportional to what's
        // actually being viewed.
        function load(id, initialPage, initialFrac) {
            ensureConfigured();
            if (!window.pdfjsLib) {
                return Promise.reject(new Error('pdfjsLib not loaded'));
            }
            var baseUrl = baseUrlFor(id);
            if (currentPath === baseUrl && pdfDoc) {
                // Same document already loaded -- just jump, no reload.
                return goToPage(initialPage || 1, initialFrac);
            }
            currentPath = baseUrl;
            currentId = id;
            rangeLoadError = null;
            pdfDoc = null;
            currentPageNum = null;

            return fetch(baseUrl + '/pdf_meta')
                .then(function(res) { return res.json(); })
                .then(function(meta) {
                    if (meta.status !== 'ok' || !meta.size) {
                        var err = new Error(meta.message || 'pdf_meta returned no size');
                        err.code = meta.code || null;
                        err.relink = !!meta.relink;
                        throw err;
                    }
                    if (currentPath !== baseUrl) return null; // superseded

                    var transport = new window.pdfjsLib.PDFDataRangeTransport(meta.size, null);
                    // A failed range used to be only logged, so pdf.js waited forever for bytes that never came
                    // (stuck "loading", or a page that never rendered). Now: retry a few times with a short
                    // back-off, then fail loudly -- abort the load (rejects load()) or, if the document is already
                    // open, tell the owner through opts.onError so it can show its error/retry message.
                    var RANGE_RETRY_DELAYS = [300, 1000, 2500];
                    var rangeFailureReported = false;
                    var thisTask = null;
                    var failRanges = function(err, begin, end) {
                        if (rangeFailureReported || currentPath !== baseUrl) return;   // once per load; ignore superseded docs
                        rangeFailureReported = true;
                        console.error('pdf_range failed for ' + begin + '-' + end + ' after retries:', err);
                        var fatal = new Error('تعذّر تحميل جزء من ملف PDF' + (err && err.message ? ' (' + err.message + ')' : ''));
                        fatal.code = 'pdf_range_failed';
                        if (!pdfDoc) {
                            rangeLoadError = fatal;
                            if (thisTask) { try { thisTask.destroy(); } catch (e) {} }   // rejects the load promise below
                        } else if (opts.onError) {
                            try { opts.onError(fatal); } catch (e2) { console.error(e2); }
                        }
                    };
                    var fetchRange = function(begin, end, attempt) {
                        if (currentPath !== baseUrl) return;                           // document replaced meanwhile
                        var url = baseUrl + '/pdf_range?start=' + begin + '&length=' + (end - begin);
                        fetch(url)
                            .then(function(res) { return res.json(); })
                            .then(function(json) {
                                if (json.status !== 'ok' || typeof json.data !== 'string') {
                                    throw new Error(json.message || 'pdf_range returned no data');
                                }
                                var binaryStr = atob(json.data);
                                var len = binaryStr.length;
                                var bytes = new Uint8Array(len);
                                for (var i = 0; i < len; i++) {
                                    bytes[i] = binaryStr.charCodeAt(i);
                                }
                                if (currentPath !== baseUrl) return;
                                transport.onDataRange(begin, bytes);
                            })
                            .catch(function(err) {
                                if (attempt < RANGE_RETRY_DELAYS.length) {
                                    setTimeout(function() { fetchRange(begin, end, attempt + 1); }, RANGE_RETRY_DELAYS[attempt]);
                                } else {
                                    failRanges(err, begin, end);
                                }
                            });
                    };
                    transport.requestDataRange = function(begin, end) { fetchRange(begin, end, 0); };

                    thisTask = window.pdfjsLib.getDocument({
                        range: transport,
                        rangeChunkSize: opts.rangeChunkSize || 65536,
                        isEvalSupported: false // see file-level note above
                        // disableAutoFetch/disableStream were removed: they
                        // were never the actual fix for the eager full-file
                        // fetch behavior seen on some books. Root cause was
                        // linearized source PDFs -- their dual-xref structure
                        // (a "fast first page" xref chained via /Prev to the
                        // full xref) trips a non-MissingDataException inside
                        // PDF.js's ObjectLoader.#walk() when resolved through
                        // this custom PDFDataRangeTransport rather than native
                        // browser HTTP Range requests, and that exception path
                        // unconditionally calls requestAllChunks() -- ignoring
                        // these two flags entirely. The real fix is server-side:
                        // PDFs are de-linearized at link time (app.py's
                        // set_pdf_link_route / ocr_search_bp's relink route).
                    });
                    return thisTask.promise.catch(function(err) {
                        // Our own abort after exhausted range retries: surface that error, not pdf.js's generic one.
                        if (rangeLoadError && currentPath === baseUrl) throw rangeLoadError;
                        throw err;
                    });
                })
                .then(function(doc) {
                    if (!doc || currentPath !== baseUrl) {          // superseded
                        if (doc) doc.destroy();
                        return;
                    }
                    pdfDoc = doc;
                    return buildPlaceholders().then(function() {
                        if (currentPath !== baseUrl) return;
                        setHighlightsEnabled(highlightsOn);        // re-applies the hidden class to the (new) content
                        return goToPage(initialPage || 1, initialFrac);
                    });
                });
        }

        // Scrolls the container so page `pageNum`'s placeholder is at the
        // top -- works identically whether that page is already rendered,
        // just off-screen, or hundreds of pages away and never yet seen: the
        // placeholder's position is always correct (see buildPlaceholders),
        // and the IntersectionObserver renders it as soon as it comes near
        // the viewport as a result of this scroll, exactly as if the user
        // had scrolled there by hand.
        function goToPage(pageNum, frac) {
            if (!pdfDoc) return Promise.resolve();
            var entry = pageEntries[pageNum - 1];
            if (!entry) return Promise.resolve();

            entry.el.scrollIntoView({ block: 'start', behavior: 'auto' });
            // Optional: how far down the page to start, as a fraction of the page's height (0 = its top edge).
            if (frac > 0 && entry.el.offsetHeight) container.scrollTop += frac * entry.el.offsetHeight;
            return Promise.resolve();
        }

        // Where the reader is right now: the page at the top of the view and how far down that page the top
        // edge sits (0..0.99), so the exact spot can be restored later at any zoom or window size.
        function getScrollAnchor() {
            var page = currentPageNum;
            var entry = page ? pageEntries[page - 1] : null;
            if (!entry || !container.clientWidth || !entry.el.offsetHeight) return null;   // nothing built yet, or hidden
            var top = entry.el.getBoundingClientRect().top - container.getBoundingClientRect().top;
            var frac = -top / entry.el.offsetHeight;
            if (!(frac > 0)) frac = 0;
            if (frac > 0.99) frac = 0.99;
            return { page: page, frac: frac };
        }

        // Fully tears down the current document (called when the toggle is
        // switched off, or when navigating to something with no linked PDF)
        // so pdf.js releases its internal buffers rather than holding a large
        // scanned book in memory indefinitely.
        function unload() {
            layoutGen++;
            hlGen++;
            if (relayoutTimer) { clearTimeout(relayoutTimer); relayoutTimer = null; }
            if (pageObserver) {
                pageObserver.disconnect();
                pageObserver = null;
            }
            if (labelObserver) {
                labelObserver.disconnect();
                labelObserver = null;
            }
            pageEntries.forEach(function(entry) {
                if (entry.task) { try { entry.task.cancel(); } catch (e) {} }
            });
            if (pdfDoc) {
                pdfDoc.destroy();
                pdfDoc = null;
            }
            currentPath = null;
            currentId = null;
            currentPageNum = null;
            pageEntries = [];
            visible = {};
            // Clear `content`'s children, not `container`'s -- wiping
            // container.innerHTML here would also delete the `content` wrapper
            // element itself, and it's only ever (re)created lazily in
            // ensureConfigured() when null, so the next load would otherwise
            // silently lose the scoped drag-cursor wiring set up in setupControls().
            if (content) content.innerHTML = '';
            if (pageLabel) pageLabel.textContent = '';
        }

        return {
            load: load,
            goToPage: goToPage,
            nextPage: nextPage,
            prevPage: prevPage,
            unload: unload,
            isLoaded: function() { return pdfDoc !== null; },
            getCurrentPage: function() { return currentPageNum; },
            getScrollAnchor: getScrollAnchor,
            getPageCount: function() { return pdfDoc ? pdfDoc.numPages : 0; },
            setZoom: setZoom,
            zoomBy: zoomBy,
            fitWidth: fitWidth,
            getZoom: getZoom,
            relayout: relayout,
            refreshLabel: refreshLabel,
            setHighlightProvider: setHighlightProvider,
            setHighlightsEnabled: setHighlightsEnabled,
            refreshHighlights: refreshHighlights,
            revealHighlightOnPage: revealHighlightOnPage
        };
    }

    // The original split-view pane: same element ids, same URLs, same
    // behavior as before this file became a factory.
    var legacy = createPane({
        containerId: 'pdf-pane-viewer',
        contentId: 'pdf-pane-content',
        pageLabelId: 'pdf-pane-page-label',
        jumpInputId: 'pdf-pane-jump-input',
        jumpBtnId: 'pdf-pane-jump-btn',
        baseUrl: function(bookId) { return '/api/books/' + bookId; }
    });
    legacy.create = createPane;
    return legacy;
})();
