'use strict';

/* ================================================================
 * Novel Read — reader.js
 *
 * Three engines: html (EPUB/MOBI/FB2/TXT/HTML), pdf, comic.
 *
 * Chrome:  bars hidden by default on mobile, tap zones, scroll-to-hide,
 *          a position indicator that stays visible while immersive.
 * Memory:  windowed comic scroll, ranged PDF loading, chapter LRU,
 *          virtualised TOC, content-visibility for huge chapters.
 * ================================================================ */

export function initReader(ctx) {
  const { api, state, toast, onBookClosed } = ctx;

  const el = {
    root: document.getElementById('reader'),
    stage: document.getElementById('reader-stage'),
    title: document.getElementById('reader-title'),
    closeBtn: document.getElementById('reader-close'),
    tocBtn: document.getElementById('toc-open'),
    settingsBtn: document.getElementById('settings-open'),
    tocDrawer: document.getElementById('toc'),
    setDrawer: document.getElementById('settings'),
    prevBtn: document.getElementById('page-prev'),
    nextBtn: document.getElementById('page-next'),
    slider: document.getElementById('page-slider'),
    label: document.getElementById('page-label'),
    position: document.getElementById('reader-position'),
  };
  if (!el.root) return { open() {}, close() {} };

  const mobileMQ = window.matchMedia('(max-width: 720px), (pointer: coarse)');
  let isMobile = mobileMQ.matches;
  mobileMQ.addEventListener?.('change', (e) => { isMobile = e.matches; });

  const COMIC_ROW = 44;          // virtual TOC row height (matches style.css)
  const MAX_PDF_PIXELS = 8e6;    // canvas cap
  const CHAPTER_CACHE = 3;       // current / previous / next

  const R = {
    open: false, token: 0, mode: null, book: null, manifest: null, settings: {},
    chapter: 0, chapterTotal: 0,
    pdfTask: null, pdfDoc: null, pdfPage: 1, pdfTotal: 0, pdfRenderToken: 0, pdfRenderTask: null,
    comicPage: 0, comicTotal: 0, pageSizes: null,
    comicObserver: null, comicUnload: new Map(), comicPreload: [],
    chapterCache: new Map(), chapterPending: new Map(),
    tocItems: [], tocFilter: '',
    immersive: false, saveTimer: 0, scrollTimer: 0, ignoreScrollUntil: 0,
  };

  /* -------------------------------------------------------------- *
   * Settings
   * -------------------------------------------------------------- */
  const THEMES = {
    black: { bg: '#000000', fg: '#cfcfcf' },
    dark: { bg: '#0e0c1a', fg: '#ECE9F8' },
    light: { bg: '#f6f5f2', fg: '#1d1e22' },
    sepia: { bg: '#f5ecd9', fg: '#3b352b' },
  };
  const FONTS = {
    serif: "Georgia, 'Iowan Old Style', 'Times New Roman', serif",
    sans: "system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', sans-serif",
    mono: "ui-monospace, 'SF Mono', SFMono-Regular, Menlo, Consolas, monospace",
  };
  const DEFAULTS = {
    theme: 'black', font: 'serif', size: 19, line: 1.7, margin: 24, width: 720, align: 'left',
    comicSpread: true, comicRtl: false, comicScroll: false, comicZoom: 100,
    autoHide: isMobile,
  };

  const clamp = (v, min, max) => Math.min(Math.max(v, min), max);

  function normalizeSettings(raw) {
    const s = { ...DEFAULTS, autoHide: isMobile };
    if (!raw || typeof raw !== 'object') return s;
    if (THEMES[raw.theme]) s.theme = raw.theme;
    if (FONTS[raw.font]) s.font = raw.font;
    s.size = clamp(Number(raw.size) || s.size, 12, 32);
    s.line = clamp(Number(raw.line) || s.line, 1.2, 2.4);
    s.margin = clamp(Number(raw.margin) ?? s.margin, 0, 80);
    s.width = clamp(Number(raw.width) || s.width, 480, 1600);
    s.align = raw.align === 'justify' ? 'justify' : 'left';
    s.comicSpread = raw.comicSpread !== false;
    s.comicRtl = raw.comicRtl === true;
    s.comicScroll = raw.comicScroll === true;
    s.comicZoom = clamp(Number(raw.comicZoom) || 100, 20, 200);
    s.autoHide = raw.autoHide === undefined ? isMobile : raw.autoHide !== false;
    return s;
  }

  async function loadSettings() {
    try {
      const { settings } = await api.get('/api/settings');
      R.settings = normalizeSettings(settings && settings.reader);
    } catch {
      R.settings = normalizeSettings(null);
    }
    applySettings();
  }

  let settingsSaveTimer = 0;
  function saveSettings() {
    clearTimeout(settingsSaveTimer);
    settingsSaveTimer = setTimeout(async () => {
      try { await api.put('/api/settings', { reader: R.settings }); }
      catch (e) { if (e.status !== 401) console.error('[settings-save]', e); }
    }, 500);
  }

  function applySettings() {
    const s = R.settings;
    const t = THEMES[s.theme] || THEMES.black;
    el.root.style.setProperty('--r-bg', t.bg);
    el.root.style.setProperty('--r-fg', t.fg);
    el.root.style.setProperty('--r-font', FONTS[s.font] || FONTS.serif);
    el.root.style.setProperty('--r-size', `${s.size}px`);
    el.root.style.setProperty('--r-line', String(s.line));
    el.root.style.setProperty('--r-margin', `${s.margin}px`);
    el.root.style.setProperty('--r-width', `${s.width}px`);
    el.root.style.setProperty('--r-align', s.align);
    if (s.theme === 'light') el.root.dataset.themeLight = '1';
    else delete el.root.dataset.themeLight;
    if (!s.autoHide) setBars(false);
    if (R.mode === 'comic') renderComicView();
  }

  /* -------------------------------------------------------------- *
   * Utilities + chrome
   * -------------------------------------------------------------- */
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function setLoading() {
    el.stage.innerHTML = '<div class="reader-loading"><span class="spinner"></span></div>';
  }

  function drawersOpen() { return !el.tocDrawer.hidden || !el.setDrawer.hidden; }
  function closeDrawers() { el.tocDrawer.hidden = true; el.setDrawer.hidden = true; }

  function setBars(hidden) {
    R.immersive = !!hidden;
    el.root.classList.toggle('immersive', R.immersive);
    if (R.immersive) closeDrawers();
  }
  const hideBars = () => { if (R.settings.autoHide) setBars(true); };
  const showBars = () => setBars(false);
  const toggleBars = () => setBars(!R.immersive);

  /* -------------------------------------------------------------- *
   * Progress
   * -------------------------------------------------------------- */
  const scrollFraction = () => {
    const max = el.stage.scrollHeight - el.stage.clientHeight;
    return max > 0 ? clamp(el.stage.scrollTop / max, 0, 1) : 0;
  };

  function buildLocator() {
    if (R.mode === 'html') return { type: 'html', chapter: R.chapter, scroll: scrollFraction() };
    if (R.mode === 'pdf') return { type: 'pdf', page: R.pdfPage };
    if (R.mode === 'comic') return { type: 'comic', page: R.comicPage };
    return null;
  }

  function currentPercent() {
    if (R.mode === 'html') {
      if (R.chapterTotal <= 1) return scrollFraction();
      return clamp((R.chapter + scrollFraction()) / R.chapterTotal, 0, 1);
    }
    if (R.mode === 'pdf') return R.pdfTotal > 1 ? (R.pdfPage - 1) / (R.pdfTotal - 1) : 0;
    if (R.mode === 'comic') {
      if (R.settings.comicScroll) return scrollFraction();
      return R.comicTotal > 1 ? R.comicPage / (R.comicTotal - 1) : 0;
    }
    return 0;
  }

  async function saveProgress() {
    if (!R.book) return;
    try {
      await api.put(`/api/books/${R.book.id}/progress`, { locator: buildLocator(), percent: currentPercent() });
    } catch (e) {
      if (e.status !== 401) console.error('[progress-save]', e);
    }
  }

  /** keepalive survives page teardown; mobile browsers often skip beforeunload. */
  function saveProgressKeepalive() {
    if (!R.open || !R.book) return;
    try {
      fetch(`/api/books/${R.book.id}/progress`, {
        method: 'PUT',
        credentials: 'same-origin',
        keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ locator: buildLocator(), percent: currentPercent() }),
      }).catch(() => {});
    } catch { /* ignore */ }
  }

  function scheduleSave() {
    clearTimeout(R.saveTimer);
    R.saveTimer = setTimeout(saveProgress, 2500);
  }

  /* -------------------------------------------------------------- *
   * Slider / label / floating indicator
   * -------------------------------------------------------------- */
  function updatePosition() {
    let text = '';
    let slider = 0;
    if (R.mode === 'html') {
      const pct = currentPercent();
      slider = Math.round(pct * 1000);
      text = `${Math.round(pct * 100)}%`;
    } else if (R.mode === 'pdf') {
      slider = R.pdfTotal > 1 ? Math.round(((R.pdfPage - 1) / (R.pdfTotal - 1)) * 1000) : 0;
      text = `${R.pdfPage} / ${R.pdfTotal}`;
    } else if (R.mode === 'comic') {
      slider = R.settings.comicScroll
        ? Math.round(currentPercent() * 1000)
        : (R.comicTotal > 1 ? Math.round((R.comicPage / (R.comicTotal - 1)) * 1000) : 0);
      text = `${R.comicPage + 1} / ${R.comicTotal}`;
    }
    el.slider.value = slider;
    el.label.textContent = text;
    if (el.position) el.position.textContent = text;
  }

  let sliderDragging = false;
  el.slider.addEventListener('pointerdown', () => { sliderDragging = true; });
  el.slider.addEventListener('pointerup', () => { sliderDragging = false; });
  el.slider.addEventListener('input', () => {
    const pct = +el.slider.value / 1000;
    if (R.mode === 'html' && R.chapterTotal > 0) {
      const target = Math.min(R.chapterTotal - 1, Math.floor(pct * R.chapterTotal));
      if (target !== R.chapter) loadChapter(target, 0);
    } else if (R.mode === 'pdf' && R.pdfTotal > 0) {
      const target = 1 + Math.round(pct * (R.pdfTotal - 1));
      if (target !== R.pdfPage) goToPdfPage(target);
    } else if (R.mode === 'comic' && R.comicTotal > 0) {
      if (R.settings.comicScroll) {
        R.ignoreScrollUntil = Date.now() + 200;
        el.stage.scrollTop = pct * (el.stage.scrollHeight - el.stage.clientHeight);
        updateComicScrollPage();
        updatePosition();
      } else {
        const target = Math.round(pct * (R.comicTotal - 1));
        if (target !== R.comicPage) goToComicPage(target);
      }
    }
  });

  /* -------------------------------------------------------------- *
   * Scroll: hide chrome, track position, prefetch
   * -------------------------------------------------------------- */
  let lastScrollY = 0;
  el.stage.addEventListener('scroll', () => {
    const y = el.stage.scrollTop;
    const dy = y - lastScrollY;
    lastScrollY = y;

    const scrolling = R.mode === 'html' || (R.mode === 'comic' && R.settings.comicScroll);
    if (!scrolling) return;

    clearTimeout(R.scrollTimer);
    R.scrollTimer = setTimeout(() => {
      if (R.mode === 'comic') updateComicScrollPage();
      if (!sliderDragging) updatePosition();
      scheduleSave();
      if (R.mode === 'html') { updateTocActive(); maybePrefetchChapter(); }
    }, 120);

    // Ignore the smooth scroll produced by Next/Prev so paging never flickers the bars.
    if (Date.now() < R.ignoreScrollUntil) return;
    if (Math.abs(dy) > 20) {
      if (dy > 0 && y > 80) hideBars();
      else if (dy < 0) showBars();
    }
  }, { passive: true });

  /* -------------------------------------------------------------- *
   * Tap zones (pointer events)
   * -------------------------------------------------------------- */
  let tapStart = null;
  el.stage.addEventListener('pointerdown', (e) => {
    if (!e.isPrimary || (e.pointerType === 'mouse' && e.button !== 0)) { tapStart = null; return; }
    tapStart = { x: e.clientX, y: e.clientY, t: Date.now(), id: e.pointerId };
  }, { passive: true });

  el.stage.addEventListener('pointerup', (e) => {
    const s = tapStart;
    tapStart = null;
    if (!s || e.pointerId !== s.id) return;
    if (Date.now() - s.t > 300) return;
    if (Math.hypot(e.clientX - s.x, e.clientY - s.y) > 10) return;
    handleTap(e);
  }, { passive: true });

  el.stage.addEventListener('pointercancel', () => { tapStart = null; }, { passive: true });

  function handleTap(e) {
    if (!R.open) return;
    if (drawersOpen()) { closeDrawers(); return; }

    const t = e.target;
    if (t && t.closest && t.closest('a, button, input, select, textarea, label')) return;
    const sel = window.getSelection && window.getSelection();
    if (sel && String(sel).length) return;

    const rect = el.stage.getBoundingClientRect();
    const x = (e.clientX - rect.left) / Math.max(rect.width, 1);
    const paged = R.mode === 'pdf' || (R.mode === 'comic' && !R.settings.comicScroll);

    if (paged) {
      const rtl = R.mode === 'comic' && R.settings.comicRtl;
      if (x < 0.25) { rtl ? next() : prev(); return; }
      if (x > 0.75) { rtl ? prev() : next(); return; }
    }
    toggleBars();
  }

  /* -------------------------------------------------------------- *
   * HTML reader — chapter LRU + prefetch
   * -------------------------------------------------------------- */
  function cacheGet(n) {
    const v = R.chapterCache.get(n);
    if (v) { R.chapterCache.delete(n); R.chapterCache.set(n, v); }
    return v || null;
  }
  function cacheSet(n, v) {
    R.chapterCache.set(n, v);
    while (R.chapterCache.size > CHAPTER_CACHE) R.chapterCache.delete(R.chapterCache.keys().next().value);
  }
  function fetchChapter(n) {
    const hit = cacheGet(n);
    if (hit) return Promise.resolve(hit);
    if (R.chapterPending.has(n)) return R.chapterPending.get(n);
    const bookId = R.book.id;
    const p = (async () => {
      try {
        const ch = await api.get(`/api/books/${bookId}/chapters/${n}`);
        cacheSet(n, ch);
        return ch;
      } finally {
        R.chapterPending.delete(n);
      }
    })();
    R.chapterPending.set(n, p);
    return p;
  }
  function maybePrefetchChapter() {
    if (R.mode !== 'html' || !R.book) return;
    if (scrollFraction() >= 0.7 && R.chapter + 1 < R.chapterTotal) {
      fetchChapter(R.chapter + 1).catch(() => {});
    }
  }

  async function loadChapter(n, scrollTo = null) {
    n = clamp(n, 0, Math.max(0, R.chapterTotal - 1));
    const token = R.token;
    R.chapter = n;
    el.stage.classList.remove('page-mode', 'comic-scroll-mode');

    const cached = cacheGet(n);
    if (!cached) setLoading();

    let ch;
    try { ch = cached || await fetchChapter(n); }
    catch (e) {
      if (e.status === 401 || token !== R.token) return;
      el.stage.innerHTML = `<div class="text-page"><p class="error">${esc(e.message)}</p></div>`;
      return;
    }
    if (token !== R.token) return;

    const wrap = document.createElement('div');
    wrap.className = 'text-page';
    wrap.innerHTML = ch.html;
    // Off-screen paragraph skipping only where it pays: very long chapters.
    if (wrap.children.length > 120 || ch.html.length > 60000) wrap.classList.add('cv');

    // Internal chapter links
    wrap.querySelectorAll('a[data-chapter]').forEach((a) => {
      a.addEventListener('click', (ev) => {
        ev.preventDefault();
        const target = Number(a.dataset.chapter);
        const anchor = a.dataset.anchor;
        loadChapter(target, 0).then(() => {
          if (!anchor) return;
          const node = wrap.querySelector(`#${CSS.escape(anchor)}`);
          if (node) {
            R.ignoreScrollUntil = Date.now() + 400;
            el.stage.scrollTop = node.offsetTop - 70;
          }
        });
      });
    });

    el.stage.replaceChildren(wrap);
    el.stage.scrollTop = 0;

    requestAnimationFrame(() => {
      if (token !== R.token) return;
      if (typeof scrollTo === 'number' && scrollTo > 0) {
        el.stage.scrollTop = (el.stage.scrollHeight - el.stage.clientHeight) * scrollTo;
      }
      lastScrollY = el.stage.scrollTop;
      updatePosition();
      updateTocActive();
    });

    scheduleSave();
    // Warm the next chapter so Next feels instant.
    setTimeout(() => {
      if (token === R.token && R.chapter + 1 < R.chapterTotal) fetchChapter(R.chapter + 1).catch(() => {});
    }, 400);
  }

  function htmlNext() {
    const max = el.stage.scrollHeight - el.stage.clientHeight;
    if (el.stage.scrollTop < max - 10) {
      R.ignoreScrollUntil = Date.now() + 700;
      el.stage.scrollBy({ top: el.stage.clientHeight * 0.9, behavior: 'smooth' });
    } else if (R.chapter < R.chapterTotal - 1) {
      loadChapter(R.chapter + 1, 0);
    }
  }
  function htmlPrev() {
    if (el.stage.scrollTop > 10) {
      R.ignoreScrollUntil = Date.now() + 700;
      el.stage.scrollBy({ top: -el.stage.clientHeight * 0.9, behavior: 'smooth' });
    } else if (R.chapter > 0) {
      loadChapter(R.chapter - 1, 1);
    }
  }

  async function openHtml(book, manifest, progress) {
    R.mode = 'html';
    R.chapterTotal = (manifest.chapters || []).length || 1;
    R.chapter = 0;
    el.tocBtn.hidden = R.chapterTotal <= 1;
    el.prevBtn.hidden = false;
    el.nextBtn.hidden = false;
    const start = progress && progress.locator && progress.locator.type === 'html' ? progress.locator : null;
    updatePosition();
    await loadChapter(start ? start.chapter : 0, start ? start.scroll : 0);
  }

  /* -------------------------------------------------------------- *
   * PDF — range requests, capped canvas, page cleanup
   * -------------------------------------------------------------- */
  const PDFJS_VERSION = '6.5.438';
  const PDFJS_BASE = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/build`;
  let pdfjsPromise = null;

  function loadPdfJs() {
    if (!pdfjsPromise) {
      pdfjsPromise = import(`${PDFJS_BASE}/pdf.min.mjs`)
        .then((mod) => {
          mod.GlobalWorkerOptions.workerSrc = `${PDFJS_BASE}/pdf.worker.min.mjs`;
          return mod;
        })
        .catch(() => {
          pdfjsPromise = null;
          throw new Error('Could not load the PDF engine (offline?)');
        });
    }
    return pdfjsPromise;
  }

  async function openPdf(book, manifest, progress) {
    R.mode = 'pdf';
    R.pdfTotal = manifest.pageCount || 1;
    R.pdfPage = clamp((progress && progress.locator && progress.locator.page) || 1, 1, R.pdfTotal);
    el.stage.classList.add('page-mode');
    el.stage.classList.remove('comic-scroll-mode');
    el.tocBtn.hidden = true;
    el.prevBtn.hidden = false;
    el.nextBtn.hidden = false;
    updatePosition();
    setLoading();

    const token = R.token;
    try {
      const pdfjsLib = await loadPdfJs();
      if (token !== R.token) return;
      const url = `/api/books/${book.id}/file`;

      try {
        // Range requests: sendFile already supports them, so only the needed chunks travel.
        R.pdfTask = pdfjsLib.getDocument({
          url,
          withCredentials: true,
          rangeChunkSize: 256 * 1024,
          disableAutoFetch: true,
          disableStream: true,
        });
        R.pdfDoc = await R.pdfTask.promise;
      } catch (rangeErr) {
        if (token !== R.token) return;
        console.warn('[pdf] range loading failed, falling back to a full download');
        const res = await fetch(url, { credentials: 'same-origin' });
        if (!res.ok) throw new Error('Could not open this PDF');
        const data = new Uint8Array(await res.arrayBuffer());
        if (token !== R.token) return;
        R.pdfTask = pdfjsLib.getDocument({ data, disableAutoFetch: true, disableStream: true });
        R.pdfDoc = await R.pdfTask.promise;
      }
      if (token !== R.token) return;

      R.pdfTotal = R.pdfDoc.numPages || R.pdfTotal;
      R.pdfPage = clamp(R.pdfPage, 1, R.pdfTotal);
      el.stage.innerHTML = '<div class="page-inner"></div>';
      await renderPdfPage(R.pdfPage);
    } catch (e) {
      if (e.status === 401 || token !== R.token) return;
      el.stage.innerHTML = `<div class="page-inner" style="flex-direction:column;gap:14px;text-align:center;padding:24px">
        <p class="error" style="margin:0">${esc(e.message)}</p>
        <a class="btn primary" href="/api/books/${book.id}/file?download=1">Download the PDF</a></div>`;
      toast(e.message, { type: 'error' });
    }
  }

  async function renderPdfPage(n) {
    if (!R.pdfDoc) return;
    n = clamp(n, 1, R.pdfTotal);
    R.pdfPage = n;
    const token = ++R.pdfRenderToken;
    const inner = el.stage.querySelector('.page-inner');
    if (!inner) return;

    try { R.pdfRenderTask?.cancel(); } catch { /* ignore */ }

    try {
      const page = await R.pdfDoc.getPage(n);
      if (token !== R.pdfRenderToken) return;

      const availW = Math.max(inner.clientWidth - 16, 200);
      const availH = Math.max(inner.clientHeight - 16, 200);
      const vp1 = page.getViewport({ scale: 1 });
      const fit = Math.min(availW / vp1.width, availH / vp1.height);
      const cssW = Math.max(1, Math.floor(vp1.width * fit));
      const cssH = Math.max(1, Math.floor(vp1.height * fit));

      let dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (cssW * cssH * dpr * dpr > MAX_PDF_PIXELS) dpr = Math.sqrt(MAX_PDF_PIXELS / (cssW * cssH));

      const vp = page.getViewport({ scale: fit * dpr });
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.floor(vp.width));
      canvas.height = Math.max(1, Math.floor(vp.height));
      canvas.style.width = `${cssW}px`;
      canvas.style.height = `${cssH}px`;

      const cctx = canvas.getContext('2d', { alpha: false });
      R.pdfRenderTask = page.render({ canvas, canvasContext: cctx, viewport: vp });
      await R.pdfRenderTask.promise;
      if (token !== R.pdfRenderToken) return;

      inner.replaceChildren(canvas);
      try { page.cleanup(); } catch { /* ignore */ }

      // Warm the next page (parse only, no render).
      if (n < R.pdfTotal) R.pdfDoc.getPage(n + 1).catch(() => {});

      updatePosition();
      scheduleSave();
    } catch (e) {
      if (e && e.name === 'RenderingCancelledException') return;
      if (token !== R.pdfRenderToken) return;
      console.error('[pdf-page]', e);
      toast('Could not render this page', { type: 'error' });
    }
  }

  function goToPdfPage(n) {
    if (!R.pdfDoc) return;
    const target = clamp(n, 1, R.pdfTotal);
    if (target === R.pdfPage) return;
    renderPdfPage(target);
  }

  function destroyPdf() {
    try { R.pdfRenderTask?.cancel(); } catch { /* ignore */ }
    try { R.pdfDoc?.destroy?.(); } catch { /* ignore */ }
    try { R.pdfTask?.destroy?.(); } catch { /* ignore */ }
    R.pdfRenderTask = null;
    R.pdfDoc = null;
    R.pdfTask = null;
  }

  /* -------------------------------------------------------------- *
   * Comic — windowed scroll + light spread
   * -------------------------------------------------------------- */
  const comicPageUrl = (book, n) => `/api/books/${book.id}/pages/${n}`;

  async function openComic(book, manifest, progress) {
    R.mode = 'comic';
    R.comicTotal = manifest.pageCount || 1;
    R.pageSizes = Array.isArray(manifest.pageSizes) ? manifest.pageSizes : null;
    R.comicPage = clamp((progress && progress.locator && progress.locator.page) || 0, 0, R.comicTotal - 1);
    el.tocBtn.hidden = true;
    el.prevBtn.hidden = false;
    el.nextBtn.hidden = false;
    updatePosition();
    renderComicView();
  }

  function renderComicView() {
    if (!R.book || R.mode !== 'comic') return;
    if (R.settings.comicScroll) {
      el.stage.classList.remove('page-mode');
      el.stage.classList.add('comic-scroll-mode');
      renderComicScroll();
    } else {
      teardownComicScroll();
      el.stage.classList.add('page-mode');
      el.stage.classList.remove('comic-scroll-mode');
      renderComicSpread();
    }
  }

  function renderComicSpread() {
    if (!R.book) return;
    const s = R.settings;
    let inner = el.stage.querySelector('.page-inner');
    if (!inner) {
      el.stage.innerHTML = '<div class="page-inner"></div>';
      inner = el.stage.querySelector('.page-inner');
    }
    inner.classList.toggle('spread', !!s.comicSpread);
    inner.classList.toggle('rtl', !!(s.comicSpread && s.comicRtl));

    const spread = s.comicSpread && R.comicPage + 1 < R.comicTotal;
    const pages = spread ? [R.comicPage, R.comicPage + 1] : [R.comicPage];
    inner.innerHTML = '';
    for (const n of pages) {
      const img = document.createElement('img');
      img.src = comicPageUrl(R.book, n);
      img.alt = '';
      img.decoding = 'async';
      img.draggable = false;
      img.addEventListener('error', () => {
        const box = document.createElement('div');
        box.className = 'muted';
        box.style.cssText = 'padding:24px;text-align:center';
        box.textContent = `Page ${n + 1} failed to load`;
        img.replaceWith(box);
      }, { once: true });
      inner.appendChild(img);
    }
    preloadComic(spread ? R.comicPage + 2 : R.comicPage + 1);
    updatePosition();
    scheduleSave();
  }

  function preloadComic(from) {
    releasePreload();
    if (!R.book) return;
    for (let i = from; i < Math.min(from + 2, R.comicTotal); i++) {
      const img = new Image();
      img.decoding = 'async';
      img.src = comicPageUrl(R.book, i);
      R.comicPreload.push(img);
    }
  }
  function releasePreload() {
    for (const img of R.comicPreload) {
      img.onload = null;
      img.onerror = null;
      img.removeAttribute('src');
    }
    R.comicPreload.length = 0;
  }

  function renderComicScroll() {
    if (!R.book) return;
    const existing = el.stage.querySelector('.comic-scroll-container');
    if (existing) {
      // Zoom-only change: keep scroll position and loaded images.
      existing.style.setProperty('--comic-zoom', String(R.settings.comicZoom / 100));
      return;
    }

    teardownComicScroll();
    const container = document.createElement('div');
    container.className = 'comic-scroll-container';
    container.style.setProperty('--comic-zoom', String(R.settings.comicZoom / 100));

    const sizes = R.pageSizes || [];
    const frag = document.createDocumentFragment();
    for (let i = 0; i < R.comicTotal; i++) {
      const d = document.createElement('div');
      d.className = 'comic-page';
      d.dataset.page = String(i);
      const wh = sizes[i];
      // Real height immediately -> correct total scroll height, no jumps.
      d.style.setProperty('--ar', wh && wh[0] > 0 && wh[1] > 0 ? `${wh[0]} / ${wh[1]}` : '2 / 3');
      frag.appendChild(d);
    }
    container.appendChild(frag);
    el.stage.replaceChildren(container);
    el.stage.scrollTop = 0;
    observeComicPages(container);

    requestAnimationFrame(() => {
      if (R.comicPage > 0) jumpToComicPlaceholder(R.comicPage, false);
      lastScrollY = el.stage.scrollTop;
      updatePosition();
      scheduleSave();
    });
  }

  function observeComicPages(container) {
    const margin = Math.round((el.stage.clientHeight || window.innerHeight) * 2);
    R.comicObserver = new IntersectionObserver((entries) => {
      for (const en of entries) {
        const d = en.target;
        const i = Number(d.dataset.page);
        if (en.isIntersecting) loadComicPage(d, i);
        else scheduleComicUnload(d, i);
      }
    }, { root: el.stage, rootMargin: `${margin}px 0px`, threshold: 0 });
    for (const d of container.children) R.comicObserver.observe(d);
  }

  function loadComicPage(d, i) {
    const t = R.comicUnload.get(i);
    if (t) { clearTimeout(t); R.comicUnload.delete(i); }
    if (d.dataset.loaded === '1' || d.dataset.loading === '1' || !R.book) return;

    d.dataset.loading = '1';
    const img = document.createElement('img');
    img.alt = '';
    img.decoding = 'async';
    img.draggable = false;
    img.addEventListener('load', () => {
      delete d.dataset.loading;
      d.dataset.loaded = '1';
      if (img.naturalWidth && img.naturalHeight) {
        d.style.setProperty('--ar', `${img.naturalWidth} / ${img.naturalHeight}`);
      }
    }, { once: true });
    img.addEventListener('error', () => {
      delete d.dataset.loading;
      d.dataset.loaded = '0';
    }, { once: true });
    img.src = comicPageUrl(R.book, i);
    d.appendChild(img);
  }

  function scheduleComicUnload(d, i) {
    if (R.comicUnload.has(i)) return;
    const t = setTimeout(() => {
      R.comicUnload.delete(i);
      if (!d.isConnected) return;
      d.innerHTML = '';
      d.dataset.loaded = '0';
      delete d.dataset.loading;
    }, 1500);
    R.comicUnload.set(i, t);
  }

  function teardownComicScroll() {
    if (R.comicObserver) { R.comicObserver.disconnect(); R.comicObserver = null; }
    for (const t of R.comicUnload.values()) clearTimeout(t);
    R.comicUnload.clear();
  }

  function updateComicScrollPage() {
    if (R.mode !== 'comic' || !R.settings.comicScroll) return;
    const c = el.stage.querySelector('.comic-scroll-container');
    if (!c || !c.children.length) return;
    const pages = c.children;
    const top = el.stage.scrollTop + 4;
    let lo = 0, hi = pages.length - 1, best = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (pages[mid].offsetTop <= top) { best = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    R.comicPage = best;
  }

  function jumpToComicPlaceholder(n, smooth) {
    const c = el.stage.querySelector('.comic-scroll-container');
    const d = c && c.children[n];
    if (!d) return;
    R.ignoreScrollUntil = Date.now() + (smooth ? 800 : 150);
    el.stage.scrollTo({ top: Math.max(0, d.offsetTop - 8), behavior: smooth ? 'smooth' : 'auto' });
  }

  function goToComicPage(n) {
    n = clamp(n, 0, R.comicTotal - 1);
    if (n === R.comicPage && !R.settings.comicScroll) return;
    R.comicPage = n;
    if (R.settings.comicScroll) jumpToComicPlaceholder(n, true);
    else renderComicSpread();
    updatePosition();
  }

  /* -------------------------------------------------------------- *
   * Prev / next
   * -------------------------------------------------------------- */
  const comicStep = () => (R.settings.comicScroll ? 1 : R.settings.comicSpread ? 2 : 1);

  function next() {
    if (R.mode === 'html') htmlNext();
    else if (R.mode === 'pdf') goToPdfPage(R.pdfPage + 1);
    else if (R.mode === 'comic') goToComicPage(R.comicPage + comicStep());
  }
  function prev() {
    if (R.mode === 'html') htmlPrev();
    else if (R.mode === 'pdf') goToPdfPage(R.pdfPage - 1);
    else if (R.mode === 'comic') goToComicPage(Math.max(0, R.comicPage - comicStep()));
  }
  el.prevBtn.addEventListener('click', prev);
  el.nextBtn.addEventListener('click', next);

  /* -------------------------------------------------------------- *
   * Virtualised TOC
   * -------------------------------------------------------------- */
  function renderToc() {
    const chapters = R.manifest && R.manifest.chapters;
    if (R.mode !== 'html' || !chapters || !chapters.length) {
      el.tocDrawer.innerHTML = '<p class="muted">No table of contents for this format.</p>';
      return;
    }

    el.tocDrawer.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
        <h2 style="margin:0;font-size:16px">Contents</h2>
        <button class="btn icon" data-close-toc aria-label="Close">×</button>
      </div>
      <input data-toc-filter placeholder="Filter ${chapters.length} chapters…" autocomplete="off" style="width:100%">
      <div class="toc-virtual"><div class="toc-spacer"></div></div>`;

    const vp = el.tocDrawer.querySelector('.toc-virtual');
    const spacer = el.tocDrawer.querySelector('.toc-spacer');
    const filter = el.tocDrawer.querySelector('[data-toc-filter]');

    const rebuild = () => {
      const q = R.tocFilter.trim().toLowerCase();
      R.tocItems = chapters
        .map((c, i) => ({ i, title: c.title || `Chapter ${i + 1}` }))
        .filter((it) => !q || it.title.toLowerCase().includes(q));
      spacer.style.height = `${R.tocItems.length * COMIC_ROW}px`;
      vp.scrollTop = 0;
      drawTocRows();
    };

    const drawTocRows = () => {
      const top = vp.scrollTop;
      const h = vp.clientHeight || 400;
      const first = Math.max(0, Math.floor(top / COMIC_ROW) - 6);
      const last = Math.min(R.tocItems.length, Math.ceil((top + h) / COMIC_ROW) + 6);
      let html = '';
      for (let k = first; k < last; k++) {
        const it = R.tocItems[k];
        html += `<button class="toc-row${it.i === R.chapter ? ' active' : ''}" data-chapter="${it.i}" style="top:${k * COMIC_ROW}px">${esc(it.title)}</button>`;
      }
      spacer.innerHTML = html;
    };

    el.tocDrawer._drawRows = drawTocRows;

    let raf = 0;
    vp.addEventListener('scroll', () => {
      if (raf) return;
      raf = requestAnimationFrame(() => { raf = 0; drawTocRows(); });
    }, { passive: true });

    spacer.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-chapter]');
      if (!btn) return;
      el.tocDrawer.hidden = true;
      loadChapter(Number(btn.dataset.chapter), 0);
    });

    filter.addEventListener('input', () => { R.tocFilter = filter.value; rebuild(); });
    el.tocDrawer.querySelector('[data-close-toc]').addEventListener('click', () => { el.tocDrawer.hidden = true; });

    R.tocFilter = '';
    rebuild();

    // Bring the active chapter into view.
    const active = R.tocItems.findIndex((it) => it.i === R.chapter);
    if (active >= 0) {
      vp.scrollTop = Math.max(0, active * COMIC_ROW - (vp.clientHeight || 400) / 2);
      drawTocRows();
    }
  }

  function updateTocActive() {
    if (R.mode !== 'html' || el.tocDrawer.hidden) return;
    el.tocDrawer._drawRows?.();
  }

  el.tocBtn.addEventListener('click', () => {
    const willOpen = el.tocDrawer.hidden;
    closeDrawers();
    if (willOpen) { showBars(); renderToc(); el.tocDrawer.hidden = false; }
  });

  /* -------------------------------------------------------------- *
   * Settings drawer
   * -------------------------------------------------------------- */
  const PALETTE = [['black', 'Black'], ['dark', 'Dark'], ['light', 'Light'], ['sepia', 'Sepia']];
  const FONTS_UI = [['serif', 'Georgia, serif'], ['sans', 'system-ui, sans-serif'], ['mono', 'ui-monospace, monospace']];

  const drawerHead = `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
      <h2 style="margin:0;font-size:16px">Reader settings</h2>
      <button class="btn icon" data-close-set aria-label="Close">×</button>
    </div>`;

  const chromeBlock = (s) => `
    <label style="display:flex;justify-content:space-between;align-items:center;gap:12px">
      <span>Auto-hide bars</span>
      <input type="checkbox" data-key="autoHide"${s.autoHide ? ' checked' : ''}>
    </label>
    <p class="tiny" style="color:#9A93BF;margin:-6px 0 0">Tap the centre of the page to show or hide the bars.</p>`;

  const themeBlock = (s) => `
    <div style="display:grid;gap:6px">
      <span style="color:#9A93BF;font-size:12px;text-transform:uppercase;letter-spacing:.06em">Theme</span>
      <div style="display:flex;gap:8px">
        ${PALETTE.map(([k, label]) => `<button class="btn${s.theme === k ? ' primary' : ''}" data-theme="${k}" style="flex:1;min-height:38px;font-size:12px">${label}</button>`).join('')}
      </div>
    </div>`;

  const rangeRow = (label, key, value, min, max, step, shown) => `
    <label>
      <span style="display:flex;justify-content:space-between"><span>${label}</span><span class="muted">${shown}</span></span>
      <input type="range" min="${min}" max="${max}" step="${step}" value="${value}" data-key="${key}">
    </label>`;

  function renderSettings() {
    const s = R.settings;
    let bodyHtml;

    if (R.mode === 'comic') {
      bodyHtml = `
        ${chromeBlock(s)}
        <label style="display:flex;justify-content:space-between;align-items:center;gap:12px">
          <span>Vertical scroll</span>
          <input type="checkbox" data-key="comicScroll"${s.comicScroll ? ' checked' : ''}>
        </label>
        ${s.comicScroll
          ? rangeRow('Zoom', 'comicZoom', s.comicZoom, 20, 200, 10, `${s.comicZoom}%`)
          : `<label style="display:flex;justify-content:space-between;align-items:center;gap:12px">
               <span>Two-page spread</span>
               <input type="checkbox" data-key="comicSpread"${s.comicSpread ? ' checked' : ''}>
             </label>
             <label style="display:flex;justify-content:space-between;align-items:center;gap:12px">
               <span>Right-to-left</span>
               <input type="checkbox" data-key="comicRtl"${s.comicRtl ? ' checked' : ''}${s.comicSpread ? '' : ' disabled'}>
             </label>`}
        ${themeBlock(s)}`;
    } else if (R.mode === 'pdf') {
      bodyHtml = `${chromeBlock(s)}${themeBlock(s)}
        <p class="tiny" style="color:#9A93BF;margin:0">Pages load on demand; only the current page is kept in memory.</p>`;
    } else {
      bodyHtml = `
        ${chromeBlock(s)}
        ${themeBlock(s)}
        <div style="display:grid;gap:6px">
          <span style="color:#9A93BF;font-size:12px;text-transform:uppercase;letter-spacing:.06em">Font</span>
          <div style="display:flex;gap:8px">
            ${FONTS_UI.map(([k, style]) => `<button class="btn${s.font === k ? ' primary' : ''}" data-font="${k}" style="flex:1;min-height:38px;font-family:${style};font-size:15px">Aa</button>`).join('')}
          </div>
        </div>
        ${rangeRow('Size', 'size', s.size, 13, 30, 1, `${s.size}px`)}
        ${rangeRow('Line height', 'line', s.line, 1.2, 2.2, 0.05, s.line.toFixed(2))}
        ${rangeRow('Margins', 'margin', s.margin, 0, 80, 4, `${s.margin}px`)}
        ${rangeRow('Max width', 'width', s.width, 480, 1400, 20, `${s.width}px`)}
        <div style="display:grid;gap:6px">
          <span style="color:#9A93BF;font-size:12px;text-transform:uppercase;letter-spacing:.06em">Alignment</span>
          <div style="display:flex;gap:8px">
            <button class="btn${s.align === 'left' ? ' primary' : ''}" data-align="left" style="flex:1">Left</button>
            <button class="btn${s.align === 'justify' ? ' primary' : ''}" data-align="justify" style="flex:1">Justify</button>
          </div>
        </div>`;
    }

    el.setDrawer.innerHTML = `${drawerHead}<div style="display:grid;gap:12px">${bodyHtml}</div>`;
    el.setDrawer.querySelector('[data-close-set]').addEventListener('click', () => { el.setDrawer.hidden = true; });

    const markGroup = (attr, value) => {
      el.setDrawer.querySelectorAll(`[${attr}]`).forEach((b) => b.classList.toggle('primary', b.getAttribute(attr) === value));
    };

    el.setDrawer.querySelectorAll('[data-theme]').forEach((b) => b.addEventListener('click', () => {
      R.settings.theme = b.dataset.theme; applySettings(); saveSettings(); markGroup('data-theme', R.settings.theme);
    }));
    el.setDrawer.querySelectorAll('[data-font]').forEach((b) => b.addEventListener('click', () => {
      R.settings.font = b.dataset.font; applySettings(); saveSettings(); markGroup('data-font', R.settings.font);
    }));
    el.setDrawer.querySelectorAll('[data-align]').forEach((b) => b.addEventListener('click', () => {
      R.settings.align = b.dataset.align; applySettings(); saveSettings(); markGroup('data-align', R.settings.align);
    }));

    el.setDrawer.querySelectorAll('input[type="range"][data-key]').forEach((input) => {
      const key = input.dataset.key;
      const out = input.previousElementSibling?.querySelector('.muted');
      input.addEventListener('input', () => {
        const v = Number(input.value);
        R.settings[key] = v;
        if (out) out.textContent = key === 'line' ? v.toFixed(2) : key === 'comicZoom' ? `${v}%` : `${v}px`;
        applySettings();
        saveSettings();
      });
    });

    el.setDrawer.querySelectorAll('input[type="checkbox"][data-key]').forEach((cb) => {
      cb.addEventListener('change', () => {
        const key = cb.dataset.key;
        R.settings[key] = cb.checked;
        if (key === 'comicScroll') { teardownComicScroll(); el.stage.innerHTML = ''; }
        applySettings();
        saveSettings();
        if (key === 'autoHide' && !cb.checked) showBars();
        if (key === 'comicSpread') {
          const rtl = el.setDrawer.querySelector('[data-key="comicRtl"]');
          if (rtl) rtl.disabled = !cb.checked;
        }
        if (key === 'comicScroll') renderSettings();
        updatePosition();
      });
    });
  }

  el.settingsBtn.addEventListener('click', () => {
    const willOpen = el.setDrawer.hidden;
    closeDrawers();
    if (willOpen) { showBars(); renderSettings(); el.setDrawer.hidden = false; }
  });

  /* -------------------------------------------------------------- *
   * Keyboard + swipe
   * -------------------------------------------------------------- */
  document.addEventListener('keydown', (e) => {
    if (!R.open) return;
    const tag = (e.target && e.target.tagName) || '';
    if (/INPUT|TEXTAREA|SELECT/.test(tag)) return;
    switch (e.key) {
      case 'Escape':
        if (drawersOpen()) { closeDrawers(); return; }
        close();
        break;
      case 'ArrowRight': case 'PageDown': e.preventDefault(); next(); break;
      case 'ArrowLeft': case 'PageUp': e.preventDefault(); prev(); break;
      case ' ': e.preventDefault(); if (e.shiftKey) prev(); else next(); break;
      case 'b': case 'B': toggleBars(); break;
      case 'f': case 'F':
        if (document.fullscreenElement) document.exitFullscreen?.();
        else el.root.requestFullscreen?.();
        break;
    }
  });

  let touchStart = null;
  el.stage.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) { touchStart = null; return; }
    touchStart = { x: e.touches[0].clientX, y: e.touches[0].clientY };
  }, { passive: true });
  el.stage.addEventListener('touchend', (e) => {
    if (!touchStart || e.changedTouches.length !== 1) return;
    const dx = e.changedTouches[0].clientX - touchStart.x;
    const dy = e.changedTouches[0].clientY - touchStart.y;
    touchStart = null;
    if (Math.abs(dx) < 60 || Math.abs(dy) > 50) return;
    if (R.mode === 'comic' || R.mode === 'pdf') { if (dx < 0) next(); else prev(); }
  }, { passive: true });

  let resizeTimer = 0;
  window.addEventListener('resize', () => {
    if (!R.open || R.mode !== 'pdf') return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { if (R.open && R.mode === 'pdf') renderPdfPage(R.pdfPage); }, 260);
  });

  /* -------------------------------------------------------------- *
   * Open / close
   * -------------------------------------------------------------- */
  async function open(book, progress) {
    if (!book) return;
    const token = ++R.token;

    R.open = true;
    R.book = book;
    R.mode = null;
    R.manifest = null;
    R.chapter = 0; R.chapterTotal = 0;
    R.pdfPage = 1; R.pdfTotal = 0; R.pdfRenderToken = 0;
    R.comicPage = 0; R.comicTotal = 0; R.pageSizes = null;
    R.chapterCache.clear(); R.chapterPending.clear();
    R.tocItems = []; R.tocFilter = '';
    state.book = book;

    el.root.hidden = false;
    document.body.style.overflow = 'hidden';
    el.title.textContent = book.title || 'Untitled';
    el.tocDrawer.hidden = true;
    el.setDrawer.hidden = true;
    el.stage.scrollTop = 0;
    el.stage.classList.remove('page-mode', 'comic-scroll-mode');
    lastScrollY = 0;
    clearTimeout(R.scrollTimer);
    clearTimeout(R.saveTimer);
    setBars(false);
    setLoading();

    await loadSettings();
    if (token !== R.token) return;
    setBars(!!(R.settings.autoHide && isMobile));

    let manifest;
    try { manifest = await api.get(`/api/books/${book.id}/manifest`); }
    catch (e) {
      if (e.status === 401 || token !== R.token) return;
      el.stage.innerHTML = `<div class="text-page"><p class="error">${esc(e.message)}</p></div>`;
      toast(e.message, { type: 'error' });
      return;
    }
    if (token !== R.token) return;
    R.manifest = manifest;

    if (manifest.reader === 'pdf') await openPdf(book, manifest, progress);
    else if (manifest.reader === 'comic') await openComic(book, manifest, progress);
    else await openHtml(book, manifest, progress);

    if (token !== R.token) return;
    updatePosition();
  }

  async function close() {
    if (!R.open) return;
    R.open = false;
    R.token++;

    clearTimeout(R.scrollTimer);
    clearTimeout(R.saveTimer);
    await saveProgress();

    teardownComicScroll();
    releasePreload();
    destroyPdf();
    R.chapterCache.clear();
    R.chapterPending.clear();

    el.root.hidden = true;
    el.stage.innerHTML = '';
    el.stage.classList.remove('page-mode', 'comic-scroll-mode');
    el.tocDrawer.hidden = true;
    el.setDrawer.hidden = true;
    el.tocDrawer.innerHTML = '';
    el.tocDrawer._drawRows = null;
    el.setDrawer.innerHTML = '';
    setBars(false);
    if (el.position) el.position.textContent = '';

    R.book = null;
    R.manifest = null;
    R.mode = null;
    R.pageSizes = null;
    state.book = null;
    document.body.style.overflow = '';
    onBookClosed?.();
  }

  el.closeBtn.addEventListener('click', close);

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') saveProgressKeepalive();
  });
  window.addEventListener('pagehide', saveProgressKeepalive);

  return { open, close };
}