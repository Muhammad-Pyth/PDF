/*
 * side-drawers.js — wires the Mailbox and Chat modules into the app:
 *
 *   • two icons stacked at the top of the left edge (email above chat);
 *     hidden by CSS while the linked-PDF pane is open;
 *   • each icon opens its own drawer from the left, with a ✕ and a drag
 *     handle (width remembered; the Chat drawer is freely resizable between
 *     CHAT_MIN_W and the viewport minus CHAT_KEEP_FREE; the Mailbox drawer
 *     keeps its 380px minimum);
 *   • only one of { Ask panel (#ai-panel), Mailbox drawer, Chat drawer } is
 *     open at a time — opening one closes the others;
 *   • while the Chat drawer is open, --left-drawer-w is set on <html> (and
 *     updated live while it is dragged) so Chat's own source overlay (.cht-ov,
 *     built by chat.js) starts at the drawer's edge and runs to the right edge
 *     of the page; the variable is removed otherwise. Ask's overlay and CSS are
 *     not touched. The overlay closes together with the Chat drawer;
 *   • library citations in the chat open that Chat overlay; the drawer stays open.
 *     Email citations switch to the Mailbox drawer and open that message;
 *   • the email icon shows the unread count.
 *
 * Needs: mailbox.js and chat.js loaded first. Touches no app.js code: it only
 * calls the global toggleAI(false) and watches #ai-panel's class.
 */
(function () {
  'use strict';
  if (document.getElementById('side-rail')) return;   // already wired

  var MIN_W = 380;                 // Mailbox drawer
  var CHAT_MIN_W = 280;            // Chat drawer: narrowest it may be dragged
  var CHAT_KEEP_FREE = 160;        // Chat drawer: px of the page always left free on the right (for its source overlay)
  var DEFS = {
    mail: { title: 'البريد', label: 'البريد', width: 720 },
    chat: { title: 'المحادثة', label: 'المحادثة', width: 520 },
    pdf: { title: 'قارئ PDF', label: 'قارئ PDF', width: 860 }
  };
  var ORDER = ['mail', 'chat', 'pdf'];                     // top to bottom
  var SVG = {
    mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><polyline points="3 7 12 13 21 7"/>',
    chat: '<path d="M4 5h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H10l-5 4v-4H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z"/>' +
          '<line x1="8" y1="10" x2="16" y2="10"/><line x1="8" y1="13" x2="13" y2="13"/>',
    pdf: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><polyline points="14 3 14 8 19 8"/>' +
         '<line x1="9" y1="13" x2="15" y2="13"/><line x1="9" y1="17" x2="13" y2="17"/>'
  };
  var CLOSE_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><line x1="6" y1="6" x2="18" y2="18"/><line x1="18" y1="6" x2="6" y2="18"/></svg>';

  var root = document.documentElement;
  var state = { open: null, ctl: {} };
  var btn = {}, drawer = {}, badgeEl = null;

  // ── tiny helpers ──────────────────────────────────────────────────────
  function el(tag, props) {
    var n = document.createElement(tag);
    for (var k in props) {
      if (k === 'class') n.className = props[k];
      else if (k === 'text') n.textContent = props[k];
      else if (k === 'html') n.innerHTML = props[k];      // only ever called with the constant strings above
      else n.setAttribute(k, props[k]);
    }
    return n;
  }
  function store(key, value) {                           // localStorage may be blocked: never throw
    try {
      if (value === undefined) return window.localStorage.getItem(key);
      window.localStorage.setItem(key, String(value));
    } catch (e) { /* ignore */ }
    return null;
  }
  function minWidth(name) { return name === 'chat' ? CHAT_MIN_W : MIN_W; }
  function maxWidth(name) {
    var vw = window.innerWidth;
    return Math.max(minWidth(name), name === 'chat' ? vw - CHAT_KEEP_FREE : vw - 120);
  }
  function clamp(name, w) { return Math.max(minWidth(name), Math.min(maxWidth(name), Math.round(w))); }
  function widthOf(name) { return clamp(name, parseInt(store('sd.width.' + name), 10) || DEFS[name].width); }
  function syncOverlayVar(w) {
    if (state.open === 'chat') root.style.setProperty('--left-drawer-w', (w || widthOf('chat')) + 'px');
    else root.style.removeProperty('--left-drawer-w');
  }

  // ── build ─────────────────────────────────────────────────────────────
  var rail = el('nav', { id: 'side-rail', 'aria-label': 'البريد والمحادثة وقارئ PDF' });
  ORDER.forEach(function (name) {
    var b = el('button', {
      id: 'rail-' + name, 'class': 'rail-btn', type: 'button',
      title: DEFS[name].label, 'aria-label': DEFS[name].label, 'aria-pressed': 'false',
      html: '<svg class="rail-svg" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">' + SVG[name] + '</svg>'
    });
    if (name === 'mail') {
      badgeEl = el('span', { 'class': 'rail-badge', hidden: '' });
      b.appendChild(badgeEl);
    }
    b.addEventListener('click', function () { toggle(name); });
    btn[name] = b; rail.appendChild(b);

    var d = el('aside', { id: 'drawer-' + name, 'class': 'side-drawer sd-closed', role: 'dialog', 'aria-label': DEFS[name].title });
    var close = el('button', { 'class': 'sd-close', type: 'button', title: 'إغلاق', 'aria-label': 'إغلاق', html: CLOSE_SVG });
    close.addEventListener('click', function () { hide(name); });
    d.appendChild(el('div', { 'class': 'sd-header' })).appendChild(el('span', { 'class': 'sd-title', text: DEFS[name].title }));
    d.firstChild.appendChild(close);
    d.appendChild(el('div', { 'class': 'sd-body' }));
    var handle = el('div', { 'class': 'sd-resize', role: 'separator', 'aria-orientation': 'vertical' });
    d.appendChild(handle);
    // typing inside a drawer must never trigger page-level key handlers
    d.addEventListener('keydown', function (e) { e.stopPropagation(); });
    wireResize(name, d, handle);
    drawer[name] = d;
  });
  document.body.appendChild(rail);
  ORDER.forEach(function (n) { document.body.appendChild(drawer[n]); });

  // ── open / close ──────────────────────────────────────────────────────
  function closeAskPanel() {
    var p = document.getElementById('ai-panel');
    if (p && !p.classList.contains('hidden') && typeof window.toggleAI === 'function') window.toggleAI(false);
  }

  function mountOnce(name) {
    if (state.ctl[name]) return;
    var body = drawer[name].querySelector('.sd-body');
    var mod = name === 'mail' ? window.MailboxModule : name === 'pdf' ? window.PdfReaderModule : window.ChatModule;
    if (!mod) { body.appendChild(el('div', { 'class': 'sd-fail', text: 'تعذّر تحميل الوحدة' })); state.ctl[name] = {}; return; }
    state.ctl[name] = name === 'mail'
      ? mod.mount(body, { onUnreadChange: setBadge })
      : name === 'pdf'
        ? mod.mount(body, { header: drawer[name].querySelector('.sd-header') })   // controls share the header row
        : mod.mount(body, { onEmailClick: openEmail });      // library citations: no callback -> the app's own handler runs
  }

  function show(name) {
    if (state.open === name) return;
    if (state.open) hide(state.open);
    closeAskPanel();
    mountOnce(name);
    drawer[name].style.width = widthOf(name) + 'px';
    drawer[name].classList.remove('sd-closed');
    btn[name].classList.add('on'); btn[name].setAttribute('aria-pressed', 'true');
    state.open = name;
    syncOverlayVar();
  }

  function hide(name) {
    drawer[name].classList.add('sd-closed');
    btn[name].classList.remove('on'); btn[name].setAttribute('aria-pressed', 'false');
    if (state.open === name) state.open = null;
    if (name === 'chat' && window.ChatModule && typeof window.ChatModule.closeSource === 'function') window.ChatModule.closeSource();
    syncOverlayVar();
  }

  function toggle(name) { if (state.open === name) hide(name); else show(name); }

  function openEmail(emailId) {                           // email citation in the chat
    show('mail');
    var c = state.ctl.mail;
    if (c && typeof c.open === 'function') c.open(emailId);
  }

  // Opening the Ask panel closes whichever drawer is open.
  var ask = document.getElementById('ai-panel');
  if (ask && window.MutationObserver) {
    new MutationObserver(function () {
      if (!ask.classList.contains('hidden') && state.open) hide(state.open);
    }).observe(ask, { attributes: true, attributeFilter: ['class'] });
  }

  window.addEventListener('resize', function () {
    if (!state.open) return;
    var w = widthOf(state.open);
    drawer[state.open].style.width = w + 'px';
    syncOverlayVar(w);
  });

  // ── resize handle ─────────────────────────────────────────────────────
  function wireResize(name, d, handle) {
    handle.addEventListener('pointerdown', function (e) {
      e.preventDefault();
      try { handle.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      document.body.classList.add('sd-resizing'); handle.classList.add('dragging');
      var current = widthOf(name);
      function move(ev) {
        current = clamp(name, ev.clientX);                // the drawer is anchored at left:0
        d.style.width = current + 'px';
        if (name === 'chat' && state.open === 'chat') root.style.setProperty('--left-drawer-w', current + 'px');
      }
      function up() {
        handle.removeEventListener('pointermove', move);
        handle.removeEventListener('pointerup', up);
        handle.removeEventListener('pointercancel', up);
        document.body.classList.remove('sd-resizing'); handle.classList.remove('dragging');
        store('sd.width.' + name, current);
      }
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', up);
      handle.addEventListener('pointercancel', up);
    });
  }

  // ── unread badge ──────────────────────────────────────────────────────
  function setBadge(n) {
    n = Number(n) || 0;
    badgeEl.hidden = n <= 0;
    badgeEl.textContent = n > 99 ? '99+' : String(n);
    btn.mail.title = n > 0 ? DEFS.mail.label + ' (' + n + ')' : DEFS.mail.label;
  }

  // The mailbox is only mounted on first open, so read the count at startup.
  // The launch check runs a few seconds after the app starts: poll briefly
  // until it has finished, then stop.
  (function pollBadge(tries) {
    fetch('/api/mailbox/status').then(function (r) { return r.ok ? r.json() : null; }).then(function (s) {
      if (!s) return;
      if (typeof s.unread === 'number') setBadge(s.unread);
      if (s.enabled && !s.last_error && (s.syncing || !s.last_sync) && tries < 12) setTimeout(function () { pollBadge(tries + 1); }, 3000);
    }).catch(function () { /* mailbox not available: leave the badge hidden */ });
  })(0);

  window.SideDrawers = { open: show, close: hide, toggle: toggle, openEmail: openEmail };
})();
