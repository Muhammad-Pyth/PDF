/*
 * chat.js — self-contained chat view. Not wired into the app UI.
 *
 *   <link rel="stylesheet" href="/static/css/chat.css">
 *   <script src="/static/js/chat.js"></script>
 *   <div id="chat-host"></div>
 *   <script>
 *     const chat = ChatModule.mount(document.getElementById('chat-host'), {
 *       apiBase: '/api/chat',                          // default
 *       onCitationClick: ({bookId, slideNumber}) => {} // optional
 *       onScannedCitationClick: ({bookId, pdfPage}) => {} // optional; default: app.js openAskScannedCitation (PDF tab)
 *       onEmailClick: emailId => {}                    // optional: open it in the mailbox view
 *     });
 *     // chat.newChat();  chat.refresh();  chat.destroy();
 *   </script>
 *
 * Library citations are <a class="cht-cite" data-cht-cite data-book-id data-slide-number>.
 * They deliberately do NOT carry Ask's ai-citation-link / data-ai-cite, so Ask's
 * delegated handler never fires for them: clicking one opens Chat's own source
 * overlay (openSource below), which spans from the drawer's edge to the right
 * edge of the page. onCitationClick, if given, replaces it.
 * Email citations are <a class="cht-mail-link" data-email-id>.
 * Quran / hadith / Dorar citations are <a data-cht-q data-surah data-ayah>, <a data-cht-h data-kind data-id> and
 * <a data-cht-d data-id>: they open the app's own Quran overlay (qpPushAyahDetail), hadith overlay (hkPushDetail)
 * and the Dorar overlay (#dorar-overlay's iframe, dorar.html?id=...).
 *
 * Everything from the server or the model is HTML-escaped first; the only
 * elements ever created from it are the ones this file builds itself.
 */
(function (global) {
  'use strict';

  // Uses the app's own styled confirm modal (showAppConfirm in app.js) instead of the
  // browser's native confirm(); falls back to native only if the app function is absent.
  function askConfirm(message, onYes) {
    if (typeof global.showAppConfirm === 'function') global.showAppConfirm(message, onYes);
    else if (global.confirm(message)) onYes();
  }

  const L = {
    newChat: '+ محادثة جديدة',
    placeholder: 'اكتب رسالتك… (Enter للإرسال، Shift+Enter لسطر جديد، / للأدوات)',
    send: 'إرسال',
    stop: 'إيقاف',
    del: 'حذف',
    rename: 'إعادة تسمية',
    confirmDelete: 'حذف هذه المحادثة نهائيًا؟',
    emptyTitle: 'ابدأ محادثة',
    emptyHint: 'اسأل عن أي شيء، أو اطلب البحث في مكتبتك أو في رسائل بريدك.',
    sources: 'المصادر',
    stopped: '(أُوقف الرد)',
    idle: 'لم يصل أي ردّ من الخادم خلال المدة المحددة فتوقّف الانتظار. أعد المحاولة.',
    notConfigured: 'أضف api_key في قسم [chat] من config.ini لتفعيل المحادثة.',
    loadFail: 'تعذّر تحميل المحادثة',
    historyTitle: 'المحادثات',
    noHistory: 'لا توجد محادثات بعد',
    thinking: '…',
    providerTitle: 'نموذج الذكاء الاصطناعي',
    prevKey: 'المفتاح السابق',
    nextKey: 'المفتاح التالي',
    keyNow: 'المفتاح الحالي',
    keyWrapFirst: 'عدتَ إلى المفتاح الأول',
    keyWrapLast: 'عدتَ إلى المفتاح الأخير',
    mailLabel: 'رسالة',
    scoped: '(ضمن كتاب محدد)',
    cantOpen: 'تعذّر فتح المصدر',
    closeTip: 'إغلاق',
    think: 'التفكير',
    delMsg: 'حذف هذه الرسالة',
    chipsTitle: 'الأدوات',
    removeTag: 'إزالة الوسم',
    toolGone: 'غير متاحة حاليًا',
    chips: {                                   // order = the order of the chips (right to left in RTL)
      search_library_semantic: 'بحث بالمعنى',
      search_library_keyword: 'بحث بالنص',
      list_library_titles: 'فهرس المكتبة',
      read_book_pages: 'قراءة صفحات',
      read_heading_section: 'قراءة فصل',
      summarize_book: 'تلخيص كتاب',
      search_mailbox: 'بحث في البريد',
      read_email: 'قراءة رسالة',
      search_dictionary: 'بحث في المعاجم',
      read_dictionary_entry: 'قراءة مدخل معجم',
      web_search: 'بحث في الويب',
      search_quran: 'بحث في القرآن',
      read_ayah: 'قراءة آية',
      read_tafsir: 'قراءة تفسير',
      search_hadith: 'بحث في الحديث',
      read_hadith: 'قراءة حديث',
      lookup_narrator: 'ترجمة راوٍ',
      search_dorar: 'بحث في الدرر',
      read_dorar_hadith: 'قراءة حديث من الدرر',
      read_dorar_sharh: 'قراءة شرح'
    },
    // One chip per module; the chip opens a small list of that module's tools. A module with a single tool toggles it directly.
    groups: [                                   // order = the order of the chips (right to left in RTL)
      { id: 'library', label: 'المكتبة', tools: ['search_library_semantic', 'search_library_keyword', 'list_library_titles', 'read_book_pages', 'read_heading_section', 'summarize_book'] },
      { id: 'quran', label: 'القرآن', tools: ['search_quran', 'read_ayah', 'read_tafsir'] },
      { id: 'hadith', label: 'الحديث', tools: ['search_hadith', 'read_hadith', 'lookup_narrator'] },
      { id: 'dict', label: 'المعاجم', tools: ['search_dictionary', 'read_dictionary_entry'] },
      { id: 'dorar', label: 'الدرر', tools: ['search_dorar', 'read_dorar_hadith', 'read_dorar_sharh'] },
      { id: 'mail', label: 'البريد', tools: ['search_mailbox', 'read_email'] },
      { id: 'web', label: 'الويب', tools: ['web_search'] }
    ],
    cantOpenQuran: 'تعذّر فتح نافذة القرآن',
    cantOpenHadith: 'تعذّر فتح نافذة الحديث',
    tools: {
      find_books: ['📚', 'بحث عن كتاب'],
      list_library_titles: ['📋', 'عرض عناوين المكتبة'],
      search_library_semantic: ['🔎', 'بحث بالمعنى في المكتبة'],
      search_library_keyword: ['🔤', 'بحث بالكلمات في المكتبة'],
      search_mailbox: ['✉️', 'بحث في البريد'],
      read_email: ['📖', 'قراءة رسالة'],
      read_book_pages: ['📄', 'قراءة صفحات من كتاب'],
      read_heading_section: ['📑', 'قراءة قسم تحت عنوان'],
      summarize_book: ['📚', 'تلخيص كتاب على مراحل'],
      search_dictionary: ['📖', 'بحث في المعاجم'],
      read_dictionary_entry: ['📜', 'قراءة مدخل معجم'],
      web_search: ['', 'بحث في الويب'],                  // the icon of these two is the SVG globe (see toolChip)
      read_web_page: ['', 'قراءة صفحة ويب'],
      search_quran: ['📖', 'بحث في القرآن'],
      read_ayah: ['📖', 'قراءة آية'],
      read_tafsir: ['📚', 'قراءة تفسير'],
      search_hadith: ['📜', 'بحث في الحديث'],
      read_hadith: ['📜', 'قراءة حديث'],
      lookup_narrator: ['👤', 'ترجمة راوٍ'],
      search_dorar: ['🔎', 'بحث في الدرر'],
      read_dorar_hadith: ['📜', 'قراءة حديث من الدرر'],
      read_dorar_sharh: ['📑', 'قراءة شرح']
    }
  };

  // ── tiny DOM helper ───────────────────────────────────────────────────
  // Small filled arrowhead for the key buttons (up = previous key, down = next key).
  function arrowSvg(up) {
    const NS = 'http://www.w3.org/2000/svg';
    const s = document.createElementNS(NS, 'svg');
    s.setAttribute('viewBox', '0 0 10 6'); s.setAttribute('width', '10'); s.setAttribute('height', '6'); s.setAttribute('aria-hidden', 'true');
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', up ? 'M5 0.5 L9.5 5.5 H0.5 Z' : 'M0.5 0.5 H9.5 L5 5.5 Z');
    p.setAttribute('fill', 'currentColor');
    s.appendChild(p);
    return s;
  }
  // Small outline globe for the web tools, drawn as SVG (the globe emoji has no glyph on some systems and showed as an empty box).
  function globeSvg() {
    const NS = 'http://www.w3.org/2000/svg';
    const s = document.createElementNS(NS, 'svg');
    s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('width', '13'); s.setAttribute('height', '13'); s.setAttribute('aria-hidden', 'true');
    s.setAttribute('fill', 'none'); s.setAttribute('stroke', 'currentColor'); s.setAttribute('stroke-width', '2');
    s.setAttribute('stroke-linecap', 'round'); s.setAttribute('stroke-linejoin', 'round');
    s.setAttribute('style', 'vertical-align:-2px;margin-inline-end:3px');
    ['M12 2a10 10 0 1 0 0 20a10 10 0 0 0 0-20z', 'M2 12h20', 'M12 2a15.3 15.3 0 0 1 4 10a15.3 15.3 0 0 1-4 10a15.3 15.3 0 0 1-4-10a15.3 15.3 0 0 1 4-10z'].forEach(d => {
      const p = document.createElementNS(NS, 'path'); p.setAttribute('d', d); s.appendChild(p);
    });
    return s;
  }

  function el(tag, attrs, children) {
    const n = document.createElement(tag);
    if (attrs) {
      for (const k in attrs) {
        const v = attrs[k];
        if (v === null || v === undefined || v === false) continue;
        if (k === 'class') n.className = v;
        else if (k === 'text') n.textContent = v;
        else if (k.slice(0, 2) === 'on' && typeof v === 'function') n.addEventListener(k.slice(2), v);
        else n.setAttribute(k, v === true ? '' : v);
      }
    }
    (children || []).forEach(c => { if (c) n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return n;
  }

  // ── safe Markdown ─────────────────────────────────────────────────────
  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  const CITE_RE = /⟦CITE:(?:(ocr):)?(\d+):(\d+)⟧([\s\S]*?)⟦\/CITE⟧/g;      // ⟦CITE:ocr:id:pdfPage⟧ = a scanned PDF page
  const MAIL_RE = /⟦MAIL:(\d+)⟧([\s\S]*?)⟦\/MAIL⟧/g;
  const QURAN_RE = /⟦QURAN:(\d+):(\d+)⟧([\s\S]*?)⟦\/QURAN⟧/g;
  const HADITH_RE = /⟦HADITH:(\w+):(\d+)⟧([\s\S]*?)⟦\/HADITH⟧/g;
  const DORAR_RE = /⟦DORAR:([\w-]+)⟧([\s\S]*?)⟦\/DORAR⟧/g;

  // ── KaTeX (lazy-loaded from static/vendor the first time a message contains math) ──
  const KATEX = '/static/vendor/katex/';   // local copy (KaTeX 0.16.11): katex.min.js/css, contrib/auto-render.min.js, fonts/
  let katexP = null;
  function loadKatex() {
    if (katexP) return katexP;
    const add = (tag, attrs) => new Promise((res, rej) => {
      const n = document.createElement(tag);
      Object.keys(attrs).forEach(k => n.setAttribute(k, attrs[k]));
      n.onload = res; n.onerror = rej; document.head.appendChild(n);
    });
    katexP = (async () => {
      const css = document.createElement('link'); css.rel = 'stylesheet'; css.href = KATEX + 'katex.min.css'; document.head.appendChild(css);
      await add('script', { src: KATEX + 'katex.min.js' });
      await add('script', { src: KATEX + 'contrib/auto-render.min.js' });
    })().catch(e => { katexP = null; throw e; });   // allow a retry on the next message if the CDN was unreachable
    return katexP;
  }
  const MATH_HINT = /\$|\\\(|\\\[/;
  function typeset(node) {                   // render $...$, $$...$$, \(...\), \[...\] inside node; raw text stays if KaTeX can't load
    if (!node || !MATH_HINT.test(node.textContent)) return;
    loadKatex().then(() => {
      if (global.renderMathInElement) global.renderMathInElement(node, {
        delimiters: [{ left: '$$', right: '$$', display: true }, { left: '\\[', right: '\\]', display: true },
                     { left: '$', right: '$', display: false }, { left: '\\(', right: '\\)', display: false }],
        throwOnError: false, ignoredTags: ['script', 'style', 'textarea', 'pre', 'code']
      });
    }).catch(() => { /* offline / blocked: the formula stays as plain text */ });
  }
  // math spans are lifted out before the Markdown rules run so *, _ and <br> never mangle them
  const MATH_RE = /\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|\$(?=\S)[^$\n]+?(?<=\S)\$(?!\d)/g;

  function inline(t) {                       // t is already escaped
    const codes = [];
    t = t.replace(/`([^`\n]+)`/g, (_, c) => { codes.push(c); return '\u0000C' + (codes.length - 1) + '\u0000'; });
    const maths = [];
    t = t.replace(MATH_RE, m => { maths.push(m.replace(/\n/g, ' ')); return '\u0000M' + (maths.length - 1) + '\u0000'; });
    t = t.replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>')
         .replace(/(^|[^*\w])\*([^*\n]+?)\*(?!\*)/g, '$1<em>$2</em>')
         .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g,
           (_, text, url) => '<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + text + '</a>');
    return t.replace(/\u0000M(\d+)\u0000/g, (_, i) => maths[Number(i)])
            .replace(/\u0000C(\d+)\u0000/g, (_, i) => '<code>' + codes[Number(i)] + '</code>');
  }

  function renderMarkdown(raw) {
    const lines = String(raw).replace(/\r\n/g, '\n').split('\n');
    const out = [];
    let i = 0;
    const isTableSep = s => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(s);
    const cells = s => s.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
    while (i < lines.length) {
      const line = lines[i];
      if (/^\s*```/.test(line)) {                         // fenced code
        const buf = []; i++;
        while (i < lines.length && !/^\s*```/.test(lines[i])) buf.push(lines[i++]);
        i++;
        out.push('<pre dir="ltr"><code>' + esc(buf.join('\n')) + '</code></pre>');
        continue;
      }
      if (!line.trim()) { i++; continue; }
      let m;
      if ((m = /^(#{1,4})\s+(.*)$/.exec(line))) {          // heading
        const lvl = m[1].length + 1;
        out.push('<h' + lvl + '>' + inline(esc(m[2])) + '</h' + lvl + '>'); i++; continue;
      }
      if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { out.push('<hr>'); i++; continue; }
      if (line.indexOf('|') >= 0 && i + 1 < lines.length && isTableSep(lines[i + 1]) && lines[i + 1].indexOf('-') >= 0) {
        const head = cells(line); i += 2;
        const rows = [];
        while (i < lines.length && lines[i].indexOf('|') >= 0 && lines[i].trim()) rows.push(cells(lines[i++]));
        out.push('<div class="cht-tablewrap"><table><thead><tr>' + head.map(c => '<th>' + inline(esc(c)) + '</th>').join('') +
          '</tr></thead><tbody>' + rows.map(r => '<tr>' + r.map(c => '<td>' + inline(esc(c)) + '</td>').join('') + '</tr>').join('') +
          '</tbody></table></div>');
        continue;
      }
      if (/^\s*>/.test(line)) {                            // blockquote
        const buf = [];
        while (i < lines.length && /^\s*>/.test(lines[i])) buf.push(lines[i++].replace(/^\s*>\s?/, ''));
        out.push('<blockquote>' + inline(esc(buf.join('\n'))).replace(/\n/g, '<br>') + '</blockquote>');
        continue;
      }
      if (/^\s*([-*•])\s+/.test(line) || /^\s*\d+[.)]\s+/.test(line)) {   // lists
        const ordered = /^\s*\d+[.)]\s+/.test(line), items = [];
        const re = ordered ? /^\s*\d+[.)]\s+(.*)$/ : /^\s*[-*•]\s+(.*)$/;
        while (i < lines.length && (m = re.exec(lines[i]))) { items.push(m[1]); i++; }
        const tag = ordered ? 'ol' : 'ul';
        out.push('<' + tag + '>' + items.map(it => '<li>' + inline(esc(it)) + '</li>').join('') + '</' + tag + '>');
        continue;
      }
      const buf = [];                                      // paragraph
      while (i < lines.length && lines[i].trim() && !/^\s*(```|#{1,4}\s|[-*•]\s|\d+[.)]\s|>)/.test(lines[i])) buf.push(lines[i++]);
      if (!buf.length) { buf.push(lines[i++]); }
      out.push('<p>' + inline(esc(buf.join('\n'))).replace(/\n/g, '<br>') + '</p>');
    }
    return out.join('');
  }

  function renderAnswer(raw) {                  // markdown + the server's citation markers -> safe HTML
    let html = renderMarkdown(raw);
    html = html.replace(CITE_RE, (_, src, b, s, t) => src
      ? '<a href="javascript:void(0)" class="cht-cite" data-cht-cite data-source="ocr" data-book-id="' + b +
        '" data-pdf-page="' + s + '">' + t + '</a>'
      : '<a href="javascript:void(0)" class="cht-cite" data-cht-cite data-book-id="' + b +
        '" data-slide-number="' + s + '">' + t + '</a>');
    html = html.replace(MAIL_RE, (_, id, t) =>
      '<a href="javascript:void(0)" class="cht-mail-link" data-email-id="' + id + '">✉ ' + t + '</a>');
    html = html.replace(QURAN_RE, (_, s, a, t) =>
      '<a href="javascript:void(0)" class="cht-cite" data-cht-q data-surah="' + s + '" data-ayah="' + a + '">' + t + '</a>');
    html = html.replace(HADITH_RE, (_, k, id, t) =>
      '<a href="javascript:void(0)" class="cht-cite" data-cht-h data-kind="' + k + '" data-id="' + id + '">' + t + '</a>');
    html = html.replace(DORAR_RE, (_, id, t) =>
      '<a href="javascript:void(0)" class="cht-cite" data-cht-d data-id="' + id + '">' + t + '</a>');
    return html;
  }

  function stripTags(t) {                       // while streaming: hide {{R1}} / {{M2}} / {{Q3}} / {{H4}} / {{D5}} and a half-typed one
    return t.replace(/\{\{[RMWQHD]\d+\}\}/g, '').replace(/\{\{[RMWQHD]?\d*\}?$/, '');
  }

  // ── mount ─────────────────────────────────────────────────────────────
  // ── Chat's own source overlay ─────────────────────────────────────────
  // Opened by a click on a library citation. It is Chat-only: Ask's overlay
  // (.ai-source-overlay-pane in app.js / style.css) is not touched or reused.
  // Geometry: from the Chat drawer's right edge (--left-drawer-w, kept live by
  // side-drawers.js while the drawer is dragged) to the right edge of the page.
  // Slide loading and lazy scrolling reuse the app's initSourceOverlayScroller
  // (called as-is, never modified).
  let ovEl = null, ovOutside = null;
  function closeSource() {
    if (ovOutside) { document.removeEventListener('mousedown', ovOutside); ovOutside = null; }
    if (ovEl) { ovEl.remove(); ovEl = null; }
  }
  function openSource(bookId, slideNumber) {
    closeSource();
    const body = el('div', { class: 'cht-ov-body' });
    const closeBtn = el('button', { type: 'button', class: 'cht-ov-close', title: L.closeTip, 'aria-label': L.closeTip, text: '×' });
    closeBtn.addEventListener('click', closeSource);
    const ov = el('div', { id: 'cht-source-overlay', class: 'cht-ov', role: 'dialog' }, [closeBtn, body]);
    document.body.appendChild(ov);
    ovEl = ov;
    ovOutside = e => { if (!ov.contains(e.target)) closeSource(); };      // same outside-click rule as Ask's overlay
    document.addEventListener('mousedown', ovOutside);
    if (typeof global.initSourceOverlayScroller === 'function') global.initSourceOverlayScroller(ov, body, bookId, slideNumber);
    else body.textContent = L.cantOpen;
  }

  // ── Quran / hadith / Dorar citations: open the app's own overlays (never navigate away from Chat) ──
  function openQuranAyah(surah, ayah) {
    if (typeof global.qpOpenOverlay !== 'function' || typeof global.qpPushAyahDetail !== 'function') return false;
    try {
      // an overlay left in cross-reference mode would receive the push into the wrong stack: leave that mode first
      if (typeof qpState !== 'undefined' && typeof QP_XREF_MODE !== 'undefined' && qpState.mode === QP_XREF_MODE &&
          typeof global.qpSwitchMode === 'function') global.qpSwitchMode('reader');
      global.qpOpenOverlay();
      global.qpPushAyahDetail(surah, ayah);
      return true;
    } catch (e) { return false; }
  }
  function openHadithDetail(kind, id) {
    if (typeof global.openHkOverlay !== 'function' || typeof global.hkPushDetail !== 'function') return false;
    try {
      if (typeof hkMode !== 'undefined' && typeof HK_XREF_MODE !== 'undefined' && hkMode === HK_XREF_MODE &&
          typeof global.hkLeaveXrefMode === 'function') global.hkLeaveXrefMode();
      global.openHkOverlay();
      global.hkPushDetail(kind === 'rawi' ? 'rawi' : 'hadith', id);
      return true;
    } catch (e) { return false; }
  }
  function openDorarHadith(id) {                // the Dorar container (iframe) opens on that hadith; dorar.net is the fallback
    const ov = document.getElementById('dorar-overlay');
    const fr = ov && ov.querySelector('iframe');
    if (!ov || !fr) { global.open('https://dorar.net/h/' + encodeURIComponent(id), '_blank', 'noopener'); return; }
    fr.src = '/dorar.html?id=' + encodeURIComponent(id);
    ov.classList.add('show');
    if (typeof global.setTopBtnOn === 'function') global.setTopBtnOn('btn-dorar-toggle', true);
  }

  function mount(container, options) {
    options = options || {};
    const base = (options.apiBase || '/api/chat').replace(/\/$/, '');
    const S = { convId: null, busy: false, controller: null, status: null, convs: [], destroyed: false, provider: 'gemini', providers: [], tags: [] };
    try { S.provider = global.localStorage.getItem('chat.provider') || 'gemini'; } catch (e) { /* storage unavailable: default */ }
    // Gemini needs the [chat] api_key; the other model brings its own key (checked server-side).
    function canChat() { return S.provider !== 'gemini' || !!(S.status && S.status.configured); }

    async function api(path, opts) {
      const res = await fetch(base + path, opts);
      let data = null;
      try { data = await res.json(); } catch (e) { /* not JSON */ }
      if (!res.ok) throw new Error((data && (data.message || data.error)) || ('HTTP ' + res.status));
      return data;
    }

    container.innerHTML = '';
    const root = el('div', { class: 'cht' });
    const sideList = el('div', { class: 'cht-convs' });
    const btnNew = el('button', { class: 'cht-btn cht-primary', type: 'button', text: L.newChat, onclick: () => newChat() });
    const side = el('aside', { class: 'cht-side' }, [btnNew, el('div', { class: 'cht-side-title', text: L.historyTitle }), sideList]);
    const sideToggle = el('button', { class: 'cht-btn cht-sidetoggle', type: 'button', text: '☰', onclick: () => root.classList.toggle('side-open') });

    const selProv = el('select', { class: 'cht-provider', hidden: true, title: L.providerTitle, 'aria-label': L.providerTitle, onchange: () => onProvider() });
    // Key arrows: previous (up) above next (down), right beside the model switch. Which key is active lives on the server.
    const keyPrev = el('button', { class: 'cht-keybtn', type: 'button', title: L.prevKey, 'aria-label': L.prevKey, onclick: () => stepKey('prev') }, [arrowSvg(true)]);
    const keyNext = el('button', { class: 'cht-keybtn', type: 'button', title: L.nextKey, 'aria-label': L.nextKey, onclick: () => stepKey('next') }, [arrowSvg(false)]);
    const keyNum = el('span', { class: 'cht-keynum', dir: 'ltr' });
    const keyBox = el('div', { class: 'cht-keys', hidden: true }, [el('div', { class: 'cht-keystack' }, [keyPrev, keyNext]), keyNum]);
    const provWrap = el('div', { class: 'cht-provwrap', hidden: true }, [selProv, keyBox]);
    const banner = el('div', { class: 'cht-banner', hidden: true });
    const msgs = el('div', { class: 'cht-messages' });
    const input = el('textarea', { class: 'cht-input', rows: '1', placeholder: L.placeholder, dir: 'auto', onkeydown: onKey, oninput: onInput, onblur: closeSlash });
    const btnSend = el('button', { class: 'cht-btn cht-primary cht-send', type: 'button', text: L.send, onclick: send });
    const btnStop = el('button', { class: 'cht-btn cht-stop', type: 'button', text: L.stop, hidden: true, onclick: stop });
    const chipBar = el('div', { class: 'cht-chips', role: 'group', 'aria-label': L.chipsTitle, hidden: true });
    const chipBtns = {};
    const box = el('div', { class: 'cht-box', onclick: ev => { if (ev.target === box) input.focus(); } }, [input]);
    const slash = el('div', { class: 'cht-slash', role: 'listbox', hidden: true });
    const composer = el('div', { class: 'cht-composer' }, [box, btnSend, btnStop, slash]);
    const topbar = el('div', { class: 'cht-topbar' }, [sideToggle, chipBar, provWrap]);
    const main = el('section', { class: 'cht-main' }, [topbar, banner, msgs, composer]);
    root.appendChild(side); root.appendChild(main); container.appendChild(root);

    // The slide-in history list must start exactly under the top bar, whatever height the chips give it.
    function fitBar() { const h = topbar.offsetHeight; if (h > 0) root.style.setProperty('--cht-bar-h', h + 'px'); }
    let barObs = null;
    if (global.ResizeObserver) { barObs = new global.ResizeObserver(fitBar); barObs.observe(topbar); }

    // ── helpers ─────────────────────────────────────────────────────────
    function nearBottom() { return msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight < 80; }
    function scrollDown(force) { if (force || nearBottom()) msgs.scrollTop = msgs.scrollHeight; }
    function autosize() { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 180) + 'px'; }
    function setBusy(b) {
      S.busy = b;
      btnSend.hidden = b; btnStop.hidden = !b; input.disabled = false;
      btnSend.disabled = !canChat();
      selProv.disabled = b;                     // the model is fixed while an answer is streaming
      renderKeys();                             // so is the key
    }
    function renderKeys() {
      const k = S.status && S.status.key;
      const show = !!k && k.total > 0 && S.provider === 'gemini';
      keyBox.hidden = !show;
      provWrap.hidden = !(show || !selProv.hidden);
      root.classList.toggle('has-keys', show);
      if (show) {
        const pos = (k.index + 1) + '/' + k.total;
        keyNum.textContent = pos; keyNum.title = L.keyNow + ' ' + pos;
        keyPrev.disabled = keyNext.disabled = S.busy || k.total < 2;
      }
      fitBar();
    }
    async function stepKey(dir) {
      if (S.busy) return;
      keyPrev.disabled = keyNext.disabled = true;
      try {
        const d = await api('/key', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dir }) });
        S.status.key = { index: d.index, total: d.total };
        if (d.wrapped) {
          const t = dir === 'next' ? L.keyWrapFirst : L.keyWrapLast;
          setBanner(t);
          global.setTimeout(() => { if (banner.textContent === t) setBanner(!canChat() ? L.notConfigured : ''); }, 3000);
        }
      } catch (e) { setBanner(e.message); }
      renderKeys();
    }
    function onProvider() {
      S.provider = selProv.value || 'gemini';
      try { global.localStorage.setItem('chat.provider', S.provider); } catch (e) { /* ignore */ }
      setBanner(!canChat() ? L.notConfigured : '');
      setBusy(S.busy);                          // also refreshes the key arrows (shown for Gemini only)
    }
    async function loadProviders() {
      try {
        const d = await api('/providers');
        S.providers = (d && d.providers) || [];
      } catch (e) { S.providers = []; }
      if (S.providers.length < 2) { S.provider = 'gemini'; return; }      // nothing to choose: layout unchanged
      if (!S.providers.some(p => p.id === S.provider)) S.provider = 'gemini';
      selProv.innerHTML = '';
      S.providers.forEach(p => selProv.appendChild(el('option', { value: p.id, text: p.label })));
      selProv.value = S.provider; selProv.hidden = false; root.classList.add('has-prov');
    }
    function setBanner(t) { banner.hidden = !t; banner.textContent = t || ''; }

    function showEmpty() {
      msgs.innerHTML = '';
      msgs.appendChild(el('div', { class: 'cht-empty' }, [
        el('div', { class: 'cht-empty-title', text: L.emptyTitle }),
        el('div', { class: 'cht-empty-hint', text: L.emptyHint })]));
    }

    // Every message row gets an X. A row that is saved carries its database id in data-mid; an unsaved one
    // (a live error, a reply still streaming) has none and is simply removed from the screen.
    function withDel(wrap, id) {
      if (id) wrap.dataset.mid = id;
      wrap.appendChild(el('button', { class: 'cht-x', type: 'button', title: L.delMsg, 'aria-label': L.delMsg, text: '✕',
        onclick: ev => { ev.stopPropagation(); removeMsg(wrap); } }));
      return wrap;
    }

    async function removeMsg(wrap) {
      if (S.busy) return;                                  // never delete rows while an answer is streaming
      const mid = wrap.dataset.mid;
      if (mid && S.convId) {
        try { await api('/conversations/' + S.convId + '/messages/' + mid, { method: 'DELETE' }); }
        catch (e) { setBanner(e.message); return; }
      }
      wrap.remove();
      if (!msgs.querySelector('.cht-msg')) showEmpty();
    }

    function userBubble(text, id, tags) {
      const kids = [];
      const list = (Array.isArray(tags) ? tags : []).filter(n => typeof n === 'string');
      if (list.length) kids.push(el('div', { class: 'cht-msgtags' }, list.map(n => el('span', { class: 'cht-tag cht-tag-view', text: L.chips[n] || n }))));
      kids.push(el('div', { class: 'cht-msgtext', text }));
      return withDel(el('div', { class: 'cht-msg cht-user' }, [el('div', { class: 'cht-bubble', dir: 'auto' }, kids)]), id);
    }

    function sourcesBlock(sources) {
      if (!sources || !sources.length) return null;
      const box = el('div', { class: 'cht-sources' }, [el('span', { class: 'cht-sources-k', text: L.sources })]);
      sources.forEach(s => {
        if (s.type === 'email') {
          box.appendChild(el('a', { href: 'javascript:void(0)', class: 'cht-chip cht-mail-link', 'data-email-id': s.email_id,
            dir: 'auto', text: '✉ ' + (s.subject || L.mailLabel) }));
        } else if (s.type === 'quran') {
          box.appendChild(el('a', { href: 'javascript:void(0)', class: 'cht-chip cht-cite', 'data-cht-q': '', 'data-surah': s.surah, 'data-ayah': s.ayah,
            dir: 'auto', text: '📖 ' + (s.label || (s.surah + ':' + s.ayah)) }));
        } else if (s.type === 'hadith') {
          box.appendChild(el('a', { href: 'javascript:void(0)', class: 'cht-chip cht-cite', 'data-cht-h': '', 'data-kind': s.kind, 'data-id': s.id,
            dir: 'auto', text: (s.kind === 'rawi' ? '👤 ' : '📜 ') + (s.label || s.id) }));
        } else if (s.type === 'dorar') {
          box.appendChild(el('a', { href: 'javascript:void(0)', class: 'cht-chip cht-cite', 'data-cht-d': '', 'data-id': s.id,
            dir: 'auto', text: '📜 ' + (s.label || s.id) }));
        } else if (s.type === 'web') {
          if (/^https?:\/\//i.test(s.url || '')) box.appendChild(el('a', { href: s.url, class: 'cht-chip', target: '_blank', rel: 'noopener noreferrer',
            dir: 'auto', title: s.url }, [globeSvg(), ' ' + String(s.title || s.url).slice(0, 70)]));
        } else if (s.type === 'scanned') {
          box.appendChild(el('a', { href: 'javascript:void(0)', class: 'cht-chip cht-cite', 'data-cht-cite': '', 'data-source': 'ocr',
            'data-book-id': s.book_id, 'data-pdf-page': s.pdf_page, 'data-title': s.title || '', dir: 'auto',
            text: '📄 ' + (s.title || '') + ' — PDF ' + s.pdf_page + (s.printed_page != null ? ' (' + s.printed_page + ')' : '') }));
        } else {
          box.appendChild(el('a', { href: 'javascript:void(0)', class: 'cht-chip cht-cite', 'data-cht-cite': '',
            'data-book-id': s.book_id, 'data-slide-number': s.slide_number, dir: 'auto',
            text: (s.title || '') + (s.label ? ' — ' + s.label : '') }));
        }
      });
      return box;
    }

    function assistantBubble(text, sources, noMath, id) {
      const body = el('div', { class: 'cht-bubble cht-md', dir: 'auto' });
      body.innerHTML = renderAnswer(text);
      if (!noMath) typeset(body);
      const wrap = el('div', { class: 'cht-msg cht-assistant' }, [body, sourcesBlock(sources)]);
      return id ? withDel(wrap, id) : wrap;                // body stays firstChild; the X is appended last
    }

    // ── conversations ───────────────────────────────────────────────────
    async function loadConvs() {
      try {
        S.convs = (await api('/conversations')).conversations;
        renderConvs();
      } catch (e) { /* sidebar is non-essential */ }
    }

    function renderConvs() {
      sideList.innerHTML = '';
      if (!S.convs.length) { sideList.appendChild(el('div', { class: 'cht-side-empty', text: L.noHistory })); return; }
      S.convs.forEach(c => {
        const delBtn = el('button', { class: 'cht-conv-del', type: 'button', title: L.del, text: '✕', onclick: ev => { ev.stopPropagation(); removeConv(c.id); } });
        const titleSpan = el('span', { class: 'cht-conv-title', dir: 'auto', text: c.title || '…', title: c.title || L.rename, ondblclick: ev => { ev.stopPropagation(); startRename(c, titleSpan); } });
        const renBtn = el('button', { class: 'cht-conv-del cht-conv-ren', type: 'button', title: L.rename, text: '✎', onclick: ev => { ev.stopPropagation(); startRename(c, titleSpan); } });
        sideList.appendChild(el('div', {
          class: 'cht-conv' + (c.id === S.convId ? ' on' : ''), 'data-id': c.id, tabindex: '0',
          onclick: () => openConv(c.id), onkeydown: ev => { if (ev.key === 'Enter' && ev.target === ev.currentTarget) openConv(c.id); }
        }, [titleSpan, renBtn, delBtn]));
      });
    }

    async function openConv(id) {
      if (S.busy) return;
      try {
        const d = await api('/conversations/' + id);
        S.convId = id;
        msgs.innerHTML = '';
        d.messages.forEach(m => msgs.appendChild(m.role === 'user' ? userBubble(m.content, m.id, m.tools) : assistantBubble(m.content, m.sources, false, m.id)));
        if (!d.messages.length) showEmpty();
        root.classList.remove('side-open');
        renderConvs(); scrollDown(true);
      } catch (e) { setBanner(L.loadFail + ': ' + e.message); }
    }

    // Manual rename: the server marks the title as locked, so a generated title never overrides it.
    function startRename(c, titleSpan) {
      const inp = el('input', { class: 'cht-conv-edit', type: 'text', dir: 'auto', maxlength: '120', value: c.title || '' });
      let settled = false;
      const finish = async save => {
        if (settled) return; settled = true;
        const v = inp.value.trim();
        if (save && v && v !== c.title) {
          try {
            await api('/conversations/' + c.id, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: v }) });
            c.title = v;
          } catch (e) { setBanner(e.message); }
        }
        renderConvs();
      };
      ['click', 'dblclick', 'keyup'].forEach(t => inp.addEventListener(t, ev => ev.stopPropagation()));
      inp.addEventListener('keydown', ev => {
        ev.stopPropagation();
        if (ev.isComposing) return;
        if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
        else if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
      });
      inp.addEventListener('blur', () => finish(true));
      titleSpan.replaceWith(inp);
      inp.focus(); inp.select();
    }

    function removeConv(id) {
      askConfirm(L.confirmDelete, async () => {
        try {
          await api('/conversations/' + id, { method: 'DELETE' });
          if (S.convId === id) newChat();
          await loadConvs();
        } catch (e) { setBanner(e.message); }
      });
    }

    function newChat() {
      if (S.busy) stop();
      S.convId = null; showEmpty(); renderConvs(); root.classList.remove('side-open'); input.focus();
    }

    // ── sending / streaming ─────────────────────────────────────────────
    // ── tool tags: chips in the top bar, removable tags in the text box, "/" menu ──
    function toolState(n) {
      const t = S.status && S.status.tools && S.status.tools[n];
      return t || { enabled: false, reason: L.toolGone };
    }
    function groupTools(g) { return g.tools.filter(n => L.chips[n]); }
    // A chip is one module. It is greyed out when every tool of the module is unavailable; "on" when any tool is tagged;
    // it carries a count when more than one of its tools is tagged.
    function renderChips() {
      if (!(S.status && S.status.tools)) return;            // an older server: no chips, nothing changes
      closePop();
      chipBar.innerHTML = '';
      Object.keys(chipBtns).forEach(k => delete chipBtns[k]);
      L.groups.forEach(g => {
        const tools = groupTools(g).filter(n => S.status.tools[n]);       // tools this server knows about
        if (!tools.length) return;                                         // an older server without this module: no chip
        const anyOn = tools.some(n => toolState(n).enabled);
        const reason = (toolState(tools[0]) || {}).reason || L.toolGone;
        const single = tools.length === 1;
        const badge = el('span', { class: 'cht-badge', hidden: true });
        const b = el('button', { class: 'cht-tg' + (anyOn ? '' : ' off'), type: 'button', 'aria-pressed': 'false', 'data-group': g.id,
          'aria-haspopup': single ? null : 'true', 'aria-expanded': single ? null : 'false',
          'aria-disabled': anyOn ? null : 'true', title: anyOn ? (single ? ((L.tools[tools[0]] || [])[1] || g.label) : g.label) : reason,
          onclick: () => { if (!anyOn) return; if (single) toggleTag(tools[0]); else togglePop(g, b); } }, [g.label, badge]);
        chipBtns[g.id] = { el: b, badge, tools };
        chipBar.appendChild(b);
      });
      chipBar.hidden = false; root.classList.add('has-chips');   // the top bar shows whenever chips exist
      syncChips(); fitBar();
    }
    function syncChips() {
      Object.keys(chipBtns).forEach(id => {
        const c = chipBtns[id], n = c.tools.filter(t => S.tags.indexOf(t) >= 0).length;
        c.el.classList.toggle('on', n > 0); c.el.setAttribute('aria-pressed', n > 0 ? 'true' : 'false');
        c.badge.hidden = n < 2; c.badge.textContent = n < 2 ? '' : String(n);
      });
      if (popOpen) renderPop();
    }
    // The tool list of a module. It is mounted on the chat root (not inside the chip bar, which scrolls sideways and would
    // clip it) and placed from the chip's own on-screen position.
    let popOpen = null, popEl = null, popOutside = null, popKey = null;
    function closePop() {
      if (popOutside) { document.removeEventListener('mousedown', popOutside, true); document.removeEventListener('keydown', popKey, true); popOutside = popKey = null; }
      if (popEl) { popEl.remove(); popEl = null; }
      if (popOpen && chipBtns[popOpen.g.id]) chipBtns[popOpen.g.id].el.setAttribute('aria-expanded', 'false');
      popOpen = null;
    }
    function renderPop() {
      if (!popOpen) return;
      popEl.innerHTML = '';
      groupTools(popOpen.g).forEach(n => {
        const st = toolState(n), on = S.tags.indexOf(n) >= 0;
        popEl.appendChild(el('button', { class: 'cht-tg cht-pop-i' + (st.enabled ? '' : ' off') + (on ? ' on' : ''), type: 'button', role: 'menuitemcheckbox',
          'aria-checked': on ? 'true' : 'false', 'aria-disabled': st.enabled ? null : 'true',
          title: st.enabled ? ((L.tools[n] || [])[1] || L.chips[n]) : (st.reason || L.toolGone), text: L.chips[n],
          onclick: () => { if (st.enabled) toggleTag(n); } }));
      });
    }
    function placePop() {
      if (!popOpen || !popEl) return;
      const rr = root.getBoundingClientRect(), cr = popOpen.btn.getBoundingClientRect();
      const w = popEl.offsetWidth || 180;
      let left = cr.left - rr.left;
      if (getComputedStyle(root).direction === 'rtl') left = cr.right - rr.left - w;      // grow from the chip's start edge
      left = Math.max(6, Math.min(left, rr.width - w - 6));
      popEl.style.left = left + 'px'; popEl.style.top = (cr.bottom - rr.top + 4) + 'px';
    }
    function togglePop(g, btn) {
      if (popOpen && popOpen.g.id === g.id) { closePop(); return; }
      closePop();
      popOpen = { g, btn };
      popEl = el('div', { class: 'cht-pop', role: 'menu', 'aria-label': g.label });
      root.appendChild(popEl); renderPop(); placePop();
      btn.setAttribute('aria-expanded', 'true');
      popOutside = e => { if (popEl && !popEl.contains(e.target) && !(popOpen && popOpen.btn.contains(e.target))) closePop(); };
      popKey = e => { if (e.key === 'Escape' && popOpen) { e.stopPropagation(); const b = popOpen.btn; closePop(); b.focus(); } };
      document.addEventListener('mousedown', popOutside, true); document.addEventListener('keydown', popKey, true);
    }
    chipBar.addEventListener('scroll', () => { if (popOpen) placePop(); });
    if (global.addEventListener) global.addEventListener('resize', () => { if (popOpen) placePop(); });
    function renderTags() {
      box.querySelectorAll('.cht-tag').forEach(n => n.remove());
      S.tags.forEach(n => box.insertBefore(el('span', { class: 'cht-tag' }, [
        el('span', { text: L.chips[n] || n }),
        el('button', { class: 'cht-tag-x', type: 'button', title: L.removeTag, 'aria-label': L.removeTag, text: '×',
          onclick: ev => { ev.stopPropagation(); removeTag(n); } })]), input));
      syncChips();
    }
    function addTag(n) {
      if (!toolState(n).enabled) return;
      if (S.tags.indexOf(n) < 0) S.tags.push(n);
      renderTags(); input.focus();
    }
    function removeTag(n) { S.tags = S.tags.filter(x => x !== n); renderTags(); input.focus(); }
    function toggleTag(n) { if (S.tags.indexOf(n) >= 0) removeTag(n); else addTag(n); }

    let slashItems = [], slashIdx = 0, slashStart = 0;
    function closeSlash() { slash.hidden = true; slashItems = []; }
    function renderSlash() {
      slash.innerHTML = '';
      slashItems.forEach((n, i) => {
        const st = toolState(n);
        slash.appendChild(el('div', { class: 'cht-slash-i' + (i === slashIdx ? ' sel' : '') + (st.enabled ? '' : ' off'), role: 'option',
          title: st.enabled ? null : (st.reason || L.toolGone),
          onmousedown: ev => { ev.preventDefault(); pickSlash(n); } },
          [el('span', { text: L.chips[n] }), el('span', { class: 'cht-slash-n', dir: 'ltr', text: n })]));
      });
      slash.hidden = false;
      const sel = slash.querySelector('.sel'); if (sel && sel.scrollIntoView) sel.scrollIntoView({ block: 'nearest' });
    }
    function updateSlash() {                                // "/" at the start or after a space opens the list; more letters filter it
      if (!(S.status && S.status.tools) || input.selectionStart !== input.selectionEnd) { closeSlash(); return; }
      const before = input.value.slice(0, input.selectionStart);
      const m = /(^|\s)\/([^\s/]*)$/.exec(before);
      if (!m) { closeSlash(); return; }
      const q = m[2].toLowerCase();
      slashItems = Object.keys(L.chips).filter(n => S.tags.indexOf(n) < 0 && (!q || L.chips[n].indexOf(q) >= 0 || n.indexOf(q) >= 0));
      if (!slashItems.length) { closeSlash(); return; }
      slashStart = before.length - m[2].length - 1;
      const firstOn = slashItems.findIndex(n => toolState(n).enabled);
      slashIdx = firstOn < 0 ? 0 : firstOn;
      renderSlash();
    }
    function pickSlash(n) {
      if (!toolState(n).enabled) return;                   // greyed entries explain themselves in their tooltip
      const end = input.selectionStart;
      input.value = input.value.slice(0, slashStart) + input.value.slice(end);
      input.setSelectionRange(slashStart, slashStart);
      closeSlash(); autosize(); addTag(n);
    }
    function onInput() { autosize(); updateSlash(); }

    // ── sending / streaming ─────────────────────────────────────────────
    function onKey(ev) {
      if (ev.isComposing) return;
      if (!slash.hidden && slashItems.length) {
        if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
          ev.preventDefault();
          slashIdx = (slashIdx + (ev.key === 'ArrowDown' ? 1 : -1) + slashItems.length) % slashItems.length; renderSlash(); return;
        }
        if (ev.key === 'Enter' || ev.key === 'Tab') { ev.preventDefault(); pickSlash(slashItems[slashIdx]); return; }
        if (ev.key === 'Escape') { ev.preventDefault(); closeSlash(); return; }
      }
      if (ev.key === 'Backspace' && S.tags.length && input.selectionStart === 0 && input.selectionEnd === 0) {
        ev.preventDefault(); removeTag(S.tags[S.tags.length - 1]); return;   // at the very start: the last tag goes first
      }
      if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); send(); }
    }

    function stop() { if (S.controller) S.controller.abort(); }

    function toolChip(name, args) {
      const t = L.tools[name] || ['🛠', name];
      const pages = args && args.from_page ? (args.book || '') + ' (' + args.from_page + (args.to_page ? '–' + args.to_page : '') + ')' : '';
      const ref = args && (args.surah !== undefined ? args.surah + (args.ayah !== undefined ? ':' + args.ayah + (args.to_ayah ? '–' + args.to_ayah : '') : '')
        : (args.hadith_id !== undefined ? '#' + args.hadith_id : (args.sharh_id !== undefined ? '#' + args.sharh_id : (args.rawi_id !== undefined ? '#' + args.rawi_id : ''))));
      const q = args && (args.query || args.name || args.sender || args.heading || args.url || pages || ref || args.root || (args.email_id !== undefined ? '#' + args.email_id : ''));
      const cats = args && Array.isArray(args.categories) && args.categories.length ? args.categories.join('، ') : '';
      const auth = args && (Array.isArray(args.authors) ? args.authors.join('، ') : (args.authors || args.author || ''));
      const filt = (cats || auth) ? ' (ضمن: ' + [cats, auth].filter(Boolean).join(' · ') + ')' : '';
      const scoped = filt + ((args && Array.isArray(args.book_ids) && args.book_ids.length) ? ' ' + L.scoped : '');
      const web = name === 'web_search' || name === 'read_web_page';
      return el('div', { class: 'cht-tool' }, [web ? globeSvg() : null, (web ? ' ' : t[0] + ' ') + t[1] + (q ? ': ' : ''), q ? el('span', { dir: 'auto', class: 'cht-tool-q', text: String(q) }) : null, scoped || null]);
    }

    async function send() {
      const text = input.value.trim();
      if (!text || S.busy || !canChat()) return;
      const tags = S.tags.slice();                          // this message's own tags; the next message starts clean
      input.value = ''; autosize();
      S.tags = []; renderTags(); closeSlash();
      const empty = msgs.querySelector('.cht-empty'); if (empty) msgs.innerHTML = '';
      const userWrap = userBubble(text, undefined, tags);
      msgs.appendChild(userWrap);
      const toolsBox = el('div', { class: 'cht-tools' });
      const body = el('div', { class: 'cht-bubble cht-md', dir: 'auto' });
      const wrap = withDel(el('div', { class: 'cht-msg cht-assistant' }, [toolsBox, body]));
      body.textContent = L.thinking;
      msgs.appendChild(wrap); scrollDown(true);
      setBusy(true); setBanner('');
      S.controller = new AbortController();
      let raw = '', pending = false, finished = false, errored = false;
      // Backstop: if the server goes completely silent past the limit it announced (meta.idle_timeout), stop waiting.
      let lastData = Date.now(), idleMs = 480000, idled = false;
      const watchdog = setInterval(() => {
        if (S.controller && Date.now() - lastData > idleMs) { idled = true; S.controller.abort(); }
      }, 5000);
      const paint = () => {
        pending = false;
        if (finished) return;            // a repaint queued by the last chunk must not overwrite the final, linked answer
        const stick = nearBottom();
        body.innerHTML = renderMarkdown(stripTags(raw)) || L.thinking;
        if (stick) msgs.scrollTop = msgs.scrollHeight;
      };
      const schedule = () => { if (!pending) { pending = true; (global.requestAnimationFrame || setTimeout)(paint); } };

      // The model's reasoning: its own collapsible box above the answer. Live only (never saved, never re-sent).
      let think = null, thinkBody = null, thoughtRaw = '';
      function addThought(d) {
        if (!think) {
          thinkBody = el('div', { class: 'cht-think-body', dir: 'auto' });
          think = el('details', { class: 'cht-think', open: true }, [el('summary', { text: L.think }), thinkBody]);
          wrap.insertBefore(think, body);
        }
        thoughtRaw += d;
        thinkBody.textContent = thoughtRaw;
        scrollDown();
      }

      function handle(e) {
        if (e.type === 'meta') {
          S.convId = e.conversation_id; if (e.idle_timeout > 0) idleMs = e.idle_timeout * 1000;
          if (e.user_message_id) userWrap.dataset.mid = e.user_message_id;
        }
        else if (e.type === 'tool') { toolsBox.appendChild(toolChip(e.name, e.args)); scrollDown(); }
        else if (e.type === 'thought') { addThought(e.delta); }
        else if (e.type === 'text') { if (think && !raw) think.open = false; raw += e.delta; schedule(); }   // answer begins: fold the reasoning
        else if (e.type === 'title') {
          const c = S.convs.find(x => x.id === e.conversation_id);
          if (c) { c.title = e.title; renderConvs(); }
        }
        else if (e.type === 'done') {
          finished = true;
          if (e.message_id) wrap.dataset.mid = e.message_id;
          const final = assistantBubble(e.text, e.sources, true);
          body.innerHTML = final.firstChild.innerHTML;
          typeset(body);
          const src = sourcesBlock(e.sources); if (src) wrap.appendChild(src);
        } else if (e.type === 'error') {
          errored = true;
          if (!raw) body.textContent = '';
          body.appendChild(el('div', { class: 'cht-error', dir: 'auto', text: e.message }));
        }
      }

      try {
        const res = await fetch(base + '/stream', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: S.controller.signal,
          body: JSON.stringify({ message: text, conversation_id: S.convId, provider: S.provider, tools: tags })
        });
        if (!res.ok) {
          let d = null; try { d = await res.json(); } catch (e) { /* ignore */ }
          throw new Error((d && (d.message || d.error)) || ('HTTP ' + res.status));
        }
        const reader = res.body.getReader(), dec = new TextDecoder('utf-8');
        let buf = '';
        for (;;) {
          const { done, value } = await reader.read();
          lastData = Date.now();
          if (done) break;
          buf += dec.decode(value, { stream: true }).replace(/\r\n/g, '\n');
          let idx;
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, idx); buf = buf.slice(idx + 2);
            block.split('\n').forEach(line => {
              if (line.indexOf('data: ') === 0) { try { handle(JSON.parse(line.slice(6))); } catch (e) { /* skip malformed */ } }
            });
          }
        }
        if (!finished && !errored) {                       // stream ended without a result
          body.appendChild(el('div', { class: 'cht-error', text: L.loadFail }));
        }
      } catch (e) {
        if (e.name === 'AbortError' && idled) {
          paint();
          body.appendChild(el('div', { class: 'cht-error', dir: 'auto', text: L.idle }));
        } else if (e.name === 'AbortError') {
          paint();
          body.appendChild(el('div', { class: 'cht-stopped', text: L.stopped }));
        } else {
          if (!raw) body.textContent = '';
          body.appendChild(el('div', { class: 'cht-error', dir: 'auto', text: e.message }));
        }
      } finally {
        clearInterval(watchdog);
        S.controller = null; setBusy(false); scrollDown();
        loadConvs();
      }
    }

    // ── delegated clicks on citation links (non-intrusive) ──────────────
    root.addEventListener('click', ev => {
      const a = ev.target.closest && ev.target.closest('a[data-cht-cite], a.cht-mail-link, a[data-cht-q], a[data-cht-h], a[data-cht-d]');
      if (!a || !root.contains(a)) return;
      if (a.hasAttribute('data-cht-q')) {
        ev.preventDefault(); ev.stopPropagation();
        if (!openQuranAyah(Number(a.getAttribute('data-surah')), Number(a.getAttribute('data-ayah')))) setBanner(L.cantOpenQuran);
      } else if (a.hasAttribute('data-cht-h')) {
        ev.preventDefault(); ev.stopPropagation();
        if (!openHadithDetail(a.getAttribute('data-kind'), Number(a.getAttribute('data-id')))) setBanner(L.cantOpenHadith);
      } else if (a.hasAttribute('data-cht-d')) {
        ev.preventDefault(); ev.stopPropagation();
        openDorarHadith(a.getAttribute('data-id'));
      } else if (a.classList.contains('cht-mail-link')) {
        const id = Number(a.getAttribute('data-email-id'));
        if (options.onEmailClick) options.onEmailClick(id);
        else root.dispatchEvent(new CustomEvent('chat:email', { bubbles: true, detail: { emailId: id } }));
      } else if (a.getAttribute('data-source') === 'ocr') {
        // A scanned page opens in the main reader as a PDF tab at that PDF page, through the same app.js function Ask uses.
        ev.preventDefault(); ev.stopPropagation();
        const id = Number(a.getAttribute('data-book-id')), pg = Number(a.getAttribute('data-pdf-page'));
        if (options.onScannedCitationClick) options.onScannedCitationClick({ bookId: id, pdfPage: pg });
        else if (typeof global.openAskScannedCitation === 'function') global.openAskScannedCitation(id, pg, ev, null, a.getAttribute('data-title') || '');
        else setBanner(L.cantOpen);
      } else {
        ev.preventDefault(); ev.stopPropagation();
        const cite = { bookId: Number(a.getAttribute('data-book-id')), slideNumber: Number(a.getAttribute('data-slide-number')) };
        if (options.onCitationClick) options.onCitationClick(cite); else openSource(cite.bookId, cite.slideNumber);
      }
    });

    // ── start ───────────────────────────────────────────────────────────
    showEmpty();
    (async () => {
      try {
        S.status = await api('/status');
        renderChips();
        await loadProviders();
        if (!canChat()) setBanner(L.notConfigured);
      } catch (e) { setBanner(e.message); }
      setBusy(false);
      loadConvs();
    })();

    return {
      newChat, openConversation: openConv, refresh: loadConvs,
      destroy() { S.destroyed = true; closePop(); if (barObs) barObs.disconnect(); if (S.controller) S.controller.abort(); closeSource(); container.innerHTML = ''; }
    };
  }

  global.ChatModule = { mount, renderMarkdown, renderAnswer, closeSource, LABELS: L };
})(typeof window !== 'undefined' ? window : this);
