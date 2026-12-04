// digits.js -- display-time Arabic-Indic digit conversion (loaded before app.js).
// Source text, databases, data-* attributes, IDs and API traffic are NEVER
// touched: only the text nodes the user sees, inside the scoped containers.
// Also exposes helpers so typed input / text filters / search highlighting
// treat Western (0-9), Arabic-Indic (٠-٩) and Persian (۰-۹) digits alike.
(function () {
    'use strict';

    var AR = '٠١٢٣٤٥٦٧٨٩';
    var WESTERN_RE = /[0-9]/;
    var NON_WESTERN_RE = /[\u0660-\u0669\u06F0-\u06F9]/g;

    function toArabic(s) {
        return String(s).replace(/[0-9]/g, function (d) { return AR.charAt(+d); });
    }

    function toWestern(s) {
        return String(s).replace(NON_WESTERN_RE, function (c) {
            var n = c.charCodeAt(0);
            return String(n >= 0x06F0 ? n - 0x06F0 : n - 0x0660);
        });
    }

    // Comparison helper for client-side text filters: digits unified, case folded.
    function norm(s) { return toWestern(s == null ? '' : s).toLowerCase(); }

    // Regex source for one character in a highlight pattern: a digit (in any
    // of the three forms) matches all three forms; other chars return null.
    function digitClass(ch) {
        var n = -1;
        if (ch >= '0' && ch <= '9') n = ch.charCodeAt(0) - 48;
        else if (ch >= '\u0660' && ch <= '\u0669') n = ch.charCodeAt(0) - 0x0660;
        else if (ch >= '\u06F0' && ch <= '\u06F9') n = ch.charCodeAt(0) - 0x06F0;
        if (n < 0) return null;
        return '[' + n + String.fromCharCode(0x0660 + n) + String.fromCharCode(0x06F0 + n) + ']';
    }

    // ── DOM conversion (text nodes only) ──
    var SCOPE = '#reader, #sidebar, #cat-curtain, #ocr-curtain, #tab-strip, #pdf-pane, ' +
                '#qp-overlay, #hk-overlay, .ai-source-slides-wrap, #bk-overlay, .bk-pop';
    var SKIP_TAGS = { SCRIPT: 1, STYLE: 1, TEXTAREA: 1, INPUT: 1, NOSCRIPT: 1 };

    function inSkippedElement(node) {
        for (var p = node.parentNode; p && p.nodeType === 1; p = p.parentNode) {
            if (SKIP_TAGS[p.nodeName] || p.isContentEditable ||
                (p.hasAttribute && p.hasAttribute('data-no-ad'))) return true;
        }
        return false;
    }

    function convertText(node) {
        var v = node.nodeValue;
        if (!v || !WESTERN_RE.test(v)) return;
        if (inSkippedElement(node)) return;
        node.nodeValue = toArabic(v);   // same length -> selections/ranges survive
    }

    function convertTree(root) {
        if (!root) return;
        if (root.nodeType === 3) { convertText(root); return; }
        if (root.nodeType !== 1) return;
        var w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        var n, list = [];
        while ((n = w.nextNode())) { if (WESTERN_RE.test(n.nodeValue)) list.push(n); }
        for (var i = 0; i < list.length; i++) convertText(list[i]);
    }

    function inScope(el) { return !!(el && el.closest && el.closest(SCOPE)); }

    function handleAdded(node) {
        if (node.nodeType === 3) { if (inScope(node.parentNode)) convertText(node); return; }
        if (node.nodeType !== 1) return;
        if (inScope(node)) { convertTree(node); return; }
        // A container that CONTAINS scoped regions was added whole (e.g. an overlay).
        var inner = node.querySelectorAll ? node.querySelectorAll(SCOPE) : [];
        for (var i = 0; i < inner.length; i++) convertTree(inner[i]);
    }

    function start() {
        document.querySelectorAll(SCOPE).forEach(convertTree);
        var mo = new MutationObserver(function (muts) {
            for (var i = 0; i < muts.length; i++) {
                var m = muts[i];
                if (m.type === 'characterData') {
                    if (inScope(m.target.parentNode)) convertText(m.target);
                } else {
                    for (var j = 0; j < m.addedNodes.length; j++) handleAdded(m.addedNodes[j]);
                }
            }
        });
        // convertText is a no-op on already-converted text, so its own writes
        // (which re-trigger this observer) cannot loop.
        mo.observe(document.body, { childList: true, characterData: true, subtree: true });
    }

    window.AD = {
        toArabic: toArabic, toWestern: toWestern, norm: norm, digitClass: digitClass,
        convertTree: convertTree, SCOPE: SCOPE
    };

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
    else start();
})();
