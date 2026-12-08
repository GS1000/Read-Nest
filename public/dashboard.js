'use strict';

/* ================================================================
 * Novel Read — dashboard.js
 * Every page that is not the reader:
 *   Home · Library · Book page · Series · Shelves · Review queue
 *   Upload dialog · Account dialog
 * ================================================================ */

export function initDashboard(ctx) {
  const { api, state, toast, navigate, refresh, setPageTitle, renderNavStorage } = ctx;
  const askConfirm = ctx.confirm;
  const askPrompt = ctx.prompt;

  let pollTimer = 0;
  let uploadBound = false;
  let stale = () => false;
  let selectMode = false;
  const selected = new Set();

  /* ============================================================== *
   * Primitives
   * ============================================================== */
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function fmtBytes(n) {
    if (!n) return '0 B';
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return `${n < 10 && i > 0 ? n.toFixed(1) : Math.round(n)} ${u[i]}`;
  }
  function fmtRelative(ts) {
    if (!ts) return '';
    const d = Math.floor((Date.now() - ts) / 1000);
    if (d < 60) return 'just now';
    if (d < 3600) return `${Math.floor(d / 60)}m ago`;
    if (d < 86400) return `${Math.floor(d / 3600)}h ago`;
    if (d < 604800) return `${Math.floor(d / 86400)}d ago`;
    return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  }
  const tagList = (t) => (Array.isArray(t) ? t : String(t || '').split(',').map((x) => x.trim()).filter(Boolean));

  function approvalPill(book) {
    if (book.approval === 'pending') return '<span class="pill pending">Pending review</span>';
    if (book.approval === 'rejected') return `<span class="pill rejected" title="${esc(book.rejectReason || '')}">Rejected</span>`;
    return '';
  }

  function coverHTML(book) {
    const initial = (book.title || '?').trim().charAt(0).toUpperCase() || '?';
    const img = book.coverUrl
      ? `<img src="${esc(book.coverUrl)}" alt="" loading="lazy" decoding="async" onerror="this.remove()">`
      : `<span class="initial" aria-hidden="true">${esc(initial)}</span>`;
    const badge = book.format ? `<span class="badge">${esc(book.format)}</span>` : '';
    const pct = Math.max(0, Math.min(1, book.percent || 0));
    const bar = pct > 0 ? `<span class="progress" style="width:${(pct * 100).toFixed(1)}%"></span>` : '';
    const fav = book.favorite ? '<span class="flagmark" aria-hidden="true">★</span>' : '';
    let mark = '';
    if (book.approval === 'pending') mark = '<span class="statemark pill pending">Review</span>';
    else if (book.approval === 'rejected') mark = '<span class="statemark pill rejected">Rejected</span>';
    else if (book.status === 'error') mark = '<span class="statemark pill rejected">Failed</span>';
    else if (book.status === 'processing') mark = '<span class="statemark pill info">Processing</span>';
    return `<div class="cover">${img}${badge}${fav}${mark}${bar}</div>`;
  }

  function bookCard(book) {
    const pick = selectMode
      ? `<label class="pick" data-pick-label><input type="checkbox" data-pick="${book.id}"${selected.has(book.id) ? ' checked' : ''} aria-label="Select ${esc(book.title)}"></label>`
      : '';
    return `<a class="book${selected.has(book.id) ? ' picked' : ''}" href="/book/${book.id}" data-link data-card="${book.id}">
      ${coverHTML(book)}${pick}
      <span class="book-title" title="${esc(book.title)}">${esc(book.title || 'Untitled')}</span>
      <span class="book-author">${esc(book.author || 'Unknown author')}</span>
    </a>`;
  }
  const bookStrip = (books) => `<div class="strip">${books.map(bookCard).join('')}</div>`;
  const bookGrid = (books) => `<div class="grid">${books.map(bookCard).join('')}</div>`;

  function bindPicks(root) {
    root.querySelectorAll('[data-pick-label]').forEach((l) => l.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); }));
    root.querySelectorAll('[data-pick]').forEach((cb) => {
      cb.addEventListener('change', () => {
        const id = Number(cb.dataset.pick);
        if (cb.checked) selected.add(id); else selected.delete(id);
        cb.closest('.book')?.classList.toggle('picked', cb.checked);
        const bar = document.querySelector('[data-bulk-count]');
        if (bar) bar.textContent = `${selected.size} selected`;
        const dis = selected.size === 0;
        root.querySelectorAll('[data-needs-selection]').forEach((b) => { b.disabled = dis; });
      });
    });
  }

  function rowHTML({ title, items, total, href, dot }) {
    if (!items || !items.length) return '';
    const more = total > items.length && href ? `<a href="${esc(href)}" data-link>See all ${total} →</a>` : '';
    return `<section class="row" style="--row-dot:${dot || 'var(--ember)'}">
      <div class="row-head"><h2>${esc(title)}</h2>${more}</div>
      ${bookStrip(items)}
    </section>`;
  }

  const skeletonGrid = (n = 12) => `<div class="grid">${Array.from({ length: n }, () =>
    '<div><div class="skeleton sk-cover"></div><div class="skeleton sk-line" style="width:80%"></div><div class="skeleton sk-line" style="width:55%"></div></div>').join('')}</div>`;

  const notFoundHTML = (what = 'page') => `<div class="empty">
    <h2>Nothing here</h2><p>That ${esc(what)} does not exist, or you do not have access to it.</p>
    <a class="btn primary" href="/" data-link style="margin-top:14px">Back home</a></div>`;

  const errorHTML = (e) => `<div class="empty">
    <h2>Could not load</h2><p class="error">${esc(e.message || 'Something went wrong.')}</p>
    <button class="btn" data-retry style="margin-top:14px">Try again</button></div>`;

  function bindRetry(view) { view.querySelector('[data-retry]')?.addEventListener('click', refresh); }

  function qs(params) {
    const out = Object.entries(params).filter(([k, v]) => {
      if (v === '' || v == null) return false;
      if (k === 'sort' && v === 'recent') return false;
      if (k === 'offset' && Number(v) === 0) return false;
      if (k === 'limit' && Number(v) === 60) return false;
      return true;
    }).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
    return out ? `?${out}` : '';
  }
  const goLibrary = (params) => navigate(`/library${qs(params)}`);

  function busy(btn, label = 'Working…') {
    if (!btn) return () => {};
    const html = btn.innerHTML;
    const disabled = btn.disabled;
    btn.disabled = true;
    btn.innerHTML = `<span class="spinner"></span> ${esc(label)}`;
    return () => { btn.disabled = disabled; btn.innerHTML = html; };
  }

  /* ============================================================== *
   * Home
   * ============================================================== */
  async function renderHome(view) {
    view.innerHTML = `<div class="skeleton" style="height:180px;border-radius:24px;margin-bottom:26px"></div>${skeletonGrid(8)}`;
    const isAdmin = !!(state.user && state.user.isAdmin);
    const [{ rows, storage }, queue] = await Promise.all([
      api.get('/api/dashboard'),
      isAdmin ? api.get('/api/admin/queue').catch(() => null) : Promise.resolve(null),
    ]);
    if (stale()) return;

    state.storage = storage;
    renderNavStorage();
    if (queue) setAdminCount(queue.items.length);

    const hour = new Date().getHours();
    const greeting = hour < 5 ? 'Late night' : hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
    const day = new Date().toLocaleDateString(undefined, { weekday: 'long' });
    const heroBook = rows.continue.items[0] || rows.recent.items[0] || null;
    const stack = (rows.continue.items.length ? rows.continue.items : rows.recent.items).slice(0, 3);
    const isEmpty = !rows.recent.items.length && !rows.processing.length;

    const parts = [];

    if (isEmpty) {
      parts.push(`<section class="hero">
        <div>
          <p class="eyebrow">${esc(greeting)} · ${esc(day)}</p>
          <h1>Your shelf is waiting for its first book.</h1>
          <p class="lede">Drop in EPUBs, PDFs, MOBI, FB2, plain text or comic archives. Everything is indexed, searchable and readable right here — with your position saved on every device.</p>
          <div class="actions"><button class="btn primary" data-open-upload>Upload your first books</button>
          <a class="btn" href="/library" data-link>Browse library</a></div>
        </div>
      </section>`);
    } else {
      parts.push(`<section class="hero">
        <div>
          <p class="eyebrow">${esc(greeting)} · ${esc(day)}</p>
          <h1>${heroBook ? (rows.continue.items.length ? 'Pick up where you left off.' : 'Something new is on the shelf.') : 'Welcome back.'}</h1>
          <p class="lede">${heroBook
            ? esc(`${heroBook.title}${heroBook.author ? ' — ' + heroBook.author : ''}${rows.continue.items.length ? ` · ${Math.round((heroBook.percent || 0) * 100)}% read` : ''}`)
            : 'Your library is ready.'}</p>
          <div class="actions">
            ${heroBook ? `<a class="btn primary" href="/read/${heroBook.id}" data-link>${rows.continue.items.length ? 'Continue reading' : 'Start reading'}</a>
              <a class="btn" href="/book/${heroBook.id}" data-link>Book details</a>` : ''}
            <a class="btn ghost" href="/library" data-link>Browse all</a>
          </div>
        </div>
        ${stack.length ? `<div class="hero-stack">${stack.map((b) => `<a href="/book/${b.id}" data-link aria-label="${esc(b.title)}">${coverHTML(b)}</a>`).join('')}</div>` : ''}
      </section>`);
    }

    if (queue && queue.items.length) {
      parts.push(`<a class="bulkbar" href="/admin" data-link style="text-decoration:none">
        <span class="pill pending">${queue.items.length} waiting</span>
        <strong>Public uploads need your review</strong>
        <span class="spacer"></span><span class="btn small primary">Open queue →</span></a>`);
    }

    parts.push(`<div class="statbar">
      <div class="stat" style="--accent-line:var(--ember)"><b>${rows.recent.total}</b><span>Books visible to you</span></div>
      <div class="stat" style="--accent-line:var(--rose)"><b>${rows.comics.total}</b><span>Comics</span></div>
      <div class="stat" style="--accent-line:var(--violet)"><b>${rows.favorites.total}</b><span>Favorites</span></div>
      <div class="stat" style="--accent-line:var(--jade)"><b>${rows.finished.total}</b><span>Finished</span></div>
      <div class="stat" style="--accent-line:var(--sky)"><b>${fmtBytes(storage ? storage.used : 0)}</b><span>${storage && storage.quota > 0 ? `of ${fmtBytes(storage.quota)}` : 'Stored'}</span></div>
    </div>`);

    if (storage && storage.quota > 0) {
      const pct = Math.min(1, storage.used / storage.quota);
      parts.push(`<div class="panel" style="margin-bottom:24px">
        <div style="display:flex;justify-content:space-between;font-size:13px;margin-bottom:8px">
          <strong>Storage</strong><span class="muted">${esc(fmtBytes(storage.used))} / ${esc(fmtBytes(storage.quota))}</span></div>
        <div class="meter${pct > .85 ? ' hot' : ''}"><i style="width:${(pct * 100).toFixed(1)}%"></i></div>
      </div>`);
    }

    if (rows.processing.length) {
      parts.push(`<section class="row" style="--row-dot:var(--sky)">
        <div class="row-head"><h2>Processing</h2><span class="muted small">Import runs in the background</span></div>
        <div class="grid">${rows.processing.map(bookCard).join('')}</div></section>`);
    }

    parts.push(rowHTML({ title: 'Continue reading', items: rows.continue.items, total: rows.continue.total, href: '/library?filter=reading&sort=lastread', dot: 'var(--ember)' }));
    parts.push(rowHTML({ title: 'Recently added', items: rows.recent.items, total: rows.recent.total, href: '/library?sort=recent', dot: 'var(--violet)' }));
    parts.push(rowHTML({ title: 'Favorites', items: rows.favorites.items, total: rows.favorites.total, href: '/library?filter=favorites', dot: 'var(--ember)' }));
    parts.push(rowHTML({ title: 'Want to read', items: rows.want.items, total: rows.want.total, href: '/library?filter=want', dot: 'var(--sky)' }));
    parts.push(rowHTML({ title: 'Comics', items: rows.comics.items, total: rows.comics.total, href: '/library?kind=comic', dot: 'var(--rose)' }));
    parts.push(rowHTML({ title: 'Public library', items: rows.public.items, total: rows.public.total, href: '/library?filter=public', dot: 'var(--jade)' }));
    parts.push(rowHTML({ title: 'Finished', items: rows.finished.items, total: rows.finished.total, href: '/library?filter=finished', dot: 'var(--jade)' }));

    view.innerHTML = parts.join('');
    view.querySelector('[data-open-upload]')?.addEventListener('click', openUpload);
    pollProcessing(rows.processing.map((b) => b.id));
  }

  function setAdminCount(n) {
    const el = document.getElementById('nav-admin-count');
    if (!el) return;
    el.textContent = String(n);
    el.hidden = !n;
  }

  function pollProcessing(ids) {
    clearInterval(pollTimer);
    if (!ids.length) return;
    const list = ids.join(',');
    pollTimer = setInterval(async () => {
      try {
        const { items } = await api.get(`/api/books/status?ids=${list}`);
        if (items.some((b) => b.status !== 'processing')) { clearInterval(pollTimer); refresh(); }
      } catch { clearInterval(pollTimer); }
    }, 2500);
  }

  /* ============================================================== *
   * Library
   * ============================================================== */
  async function renderLibrary(view, query) {
    const params = {
      q: query.q || '', kind: query.kind || '', filter: query.filter || '', tag: query.tag || '',
      shelf: query.shelf || '', sort: query.sort || 'recent',
      offset: Number(query.offset) || 0, limit: Number(query.limit) || 60,
    };
    view.innerHTML = skeletonGrid(12);
    const data = await api.get(`/api/books${qs(params)}`);
    if (stale()) return;

    const heading =
      params.kind === 'comic' ? 'Comics'
      : params.filter === 'favorites' ? 'Favorites'
      : params.filter === 'reading' ? 'Continue reading'
      : params.filter === 'want' ? 'Want to read'
      : params.filter === 'finished' ? 'Finished'
      : params.filter === 'public' ? 'Public library'
      : params.filter === 'mine' ? 'My uploads'
      : params.tag ? `Tag: ${params.tag}`
      : params.q ? `Search: ${params.q}`
      : 'Library';
    setPageTitle(heading);

    const isAdmin = !!(state.user && state.user.isAdmin);
    const filters = [
      ['all', 'All', !params.filter], ['reading', 'Reading', params.filter === 'reading'],
      ['favorites', 'Favorites', params.filter === 'favorites'], ['want', 'Want', params.filter === 'want'],
      ['finished', 'Finished', params.filter === 'finished'], ['mine', 'Mine', params.filter === 'mine'],
      ['public', 'Public', params.filter === 'public'],
    ];
    const sorts = [['recent', 'Recent'], ['title', 'Title'], ['author', 'Author'], ['series', 'Series'], ['lastread', 'Last read'], ['size', 'Size'], ['oldest', 'Oldest']];
    const kinds = [['', 'All formats'], ['book', 'Books'], ['comic', 'Comics']];

    view.innerHTML = `
      <div class="page-head">
        <div><p class="eyebrow">Browse</p><h1>${esc(heading)}</h1></div>
        <div class="actions">
          <span class="muted small">${data.total} book${data.total === 1 ? '' : 's'}</span>
          ${isAdmin ? `<button class="btn small${selectMode ? ' on' : ''}" data-toggle-select>${selectMode ? 'Cancel selection' : 'Select books'}</button>` : ''}
        </div>
      </div>

      <div class="toolbar">
        <div class="chipbar">${filters.map(([k, label, on]) => `<button class="chip${on ? ' active' : ''}" data-filter="${k}">${label}</button>`).join('')}</div>
        <span class="spacer"></span>
        ${params.tag ? `<button class="chip active" data-clear-tag>tag: ${esc(params.tag)} ✕</button>` : ''}
        <select data-sort aria-label="Sort">${sorts.map(([k, l]) => `<option value="${k}"${k === params.sort ? ' selected' : ''}>Sort: ${l}</option>`).join('')}</select>
        <select data-kind aria-label="Format">${kinds.map(([k, l]) => `<option value="${k}"${k === params.kind ? ' selected' : ''}>${l}</option>`).join('')}</select>
      </div>

      ${selectMode ? `<div class="bulkbar">
        <strong data-bulk-count>${selected.size} selected</strong>
        <span class="spacer"></span>
        <button class="btn small primary" data-group data-needs-selection ${selected.size ? '' : 'disabled'}>Group into series</button>
        <button class="btn small" data-ungroup data-needs-selection ${selected.size ? '' : 'disabled'}>Remove from series</button>
        <button class="btn small ghost" data-clear-selection>Clear</button>
      </div>` : ''}

      ${data.items.length ? bookGrid(data.items)
        : `<div class="empty"><h2>Nothing on this shelf</h2><p>${params.q ? 'No books match your search.' : 'Try a different filter, or upload something new.'}</p>
           <button class="btn primary" data-open-upload style="margin-top:14px">Upload books</button></div>`}
      ${paginationHTML(params, data)}`;

    bindPicks(view);
    view.querySelector('[data-open-upload]')?.addEventListener('click', openUpload);
    view.querySelector('[data-toggle-select]')?.addEventListener('click', () => {
      selectMode = !selectMode; selected.clear(); refresh();
    });
    view.querySelector('[data-clear-selection]')?.addEventListener('click', () => { selected.clear(); refresh(); });
    view.querySelector('[data-clear-tag]')?.addEventListener('click', () => { const p = { ...params, offset: 0 }; delete p.tag; goLibrary(p); });

    view.querySelectorAll('[data-filter]').forEach((btn) => btn.addEventListener('click', () => {
      const p = { ...params, offset: 0 };
      if (btn.dataset.filter === 'all') delete p.filter; else p.filter = btn.dataset.filter;
      goLibrary(p);
    }));
    view.querySelector('[data-sort]')?.addEventListener('change', (e) => goLibrary({ ...params, sort: e.target.value, offset: 0 }));
    view.querySelector('[data-kind]')?.addEventListener('change', (e) => {
      const p = { ...params, offset: 0 };
      if (e.target.value) p.kind = e.target.value; else delete p.kind;
      goLibrary(p);
    });
    view.querySelectorAll('[data-page]').forEach((btn) => btn.addEventListener('click', () => {
      const step = Number(params.limit) || 60;
      const next = btn.dataset.page === 'next' ? Number(params.offset) + step : Math.max(0, Number(params.offset) - step);
      goLibrary({ ...params, offset: next });
    }));

    view.querySelector('[data-group]')?.addEventListener('click', async () => {
      const name = await askPrompt({ title: 'Group into a series', label: 'Series name', placeholder: 'So I’m a Spider, So What?', confirmLabel: 'Group' });
      if (!name) return;
      try {
        const res = await api.post('/api/series/group', { bookIds: [...selected], name });
        toast(`Grouped ${selected.size} book${selected.size === 1 ? '' : 's'}`, { type: 'success' });
        selected.clear(); selectMode = false;
        navigate(`/series/${res.seriesId}`);
      } catch (e) { toast(e.message, { type: 'error' }); }
    });
    view.querySelector('[data-ungroup]')?.addEventListener('click', async () => {
      const n = selected.size;
      if (!(await askConfirm({ title: `Remove ${n} book${n === 1 ? '' : 's'} from their series?`, body: 'The books themselves are not deleted.', confirmLabel: 'Remove' }))) return;
      try {
        await api.post('/api/series/ungroup', { bookIds: [...selected] });
        toast('Removed from series', { type: 'success' });
        selected.clear(); selectMode = false; refresh();
      } catch (e) { toast(e.message, { type: 'error' }); }
    });
  }

  function paginationHTML(params, data) {
    const { total, limit, offset } = data;
    if (total <= limit) return '';
    const page = Math.floor(offset / limit) + 1;
    const pages = Math.ceil(total / limit);
    return `<div class="pager">
      <button class="btn small" data-page="prev"${offset > 0 ? '' : ' disabled'}>← Previous</button>
      <span class="muted small">Page ${page} of ${pages}</span>
      <button class="btn small" data-page="next"${offset + limit < total ? '' : ' disabled'}>Next →</button>
    </div>`;
  }

  /* ============================================================== *
   * Book page
   * ============================================================== */
  async function renderBookPage(view, id) {
    view.innerHTML = `<div class="skeleton" style="height:280px;border-radius:24px"></div>`;
    let data, shelves;
    try {
      [data, { shelves }] = await Promise.all([
        api.get(`/api/books/${id}`),
        api.get('/api/shelves').catch(() => ({ shelves: [] })),
      ]);
    } catch (e) {
      if (stale()) return;
      if (e.status === 404) { view.innerHTML = notFoundHTML('book'); return; }
      throw e;
    }
    if (stale()) return;

    const book = data.book;
    const progress = data.progress;
    setPageTitle(book.title);
    const tags = tagList(book.tags);
    const pct = Math.round((book.percent || 0) * 100);
    const ready = book.status === 'ready';
    const bleed = book.coverUrl ? `style="background-image:url('${esc(book.coverUrl)}')"` : '';

    const shelfList = shelves.map((s) => {
      const on = (book.shelves || []).includes(s.id);
      return `<label class="inline-field" style="color:var(--text);font-size:13.5px">
        <input type="checkbox" data-shelf-id="${s.id}"${on ? ' checked' : ''}> ${esc(s.name)}</label>`;
    }).join('');

    view.innerHTML = `
      <a class="backlink" href="/library" data-link>← Library</a>
      <section class="book-hero">
        <div class="bleed" ${bleed}></div><div class="scrim"></div>
        <div class="inner">
          <div>${coverHTML(book)}</div>
          <div style="min-width:0">
            <div class="book-meta-line">
              <span class="pill violet">${esc(String(book.format).toUpperCase())}</span>
              <span class="pill ${book.kind === 'comic' ? 'pending' : 'info'}">${esc(book.kind)}</span>
              ${approvalPill(book)}
              ${book.source === 'public' ? '<span class="pill approved">Public folder</span>' : ''}
              ${book.visibility === 'private' ? '<span class="pill">Private</span>' : ''}
            </div>
            <h1>${esc(book.title)}</h1>
            ${book.author ? `<div class="muted" style="font-size:16px;margin-bottom:8px">${esc(book.author)}</div>` : ''}
            ${book.series ? `<div style="margin-bottom:14px">${book.seriesId
              ? `<a class="tag" href="/series/${book.seriesId}" data-link>📚 ${esc(book.series)}${book.seriesIndex != null ? ` · #${book.seriesIndex}` : ''}</a>`
              : `<span class="tag">${esc(book.series)}</span>`}</div>` : ''}

            ${book.approval === 'rejected' ? `<p class="notice rose" style="margin-bottom:14px"><strong>Rejected:</strong> ${esc(book.rejectReason || 'No reason given')} — make it private, fix it, then share again.</p>` : ''}
            ${book.approval === 'pending' ? `<p class="notice warn" style="margin-bottom:14px">This upload is waiting for admin approval. Only you can see it in the shared library until then.</p>` : ''}
            ${book.status === 'error' ? `<p class="notice rose" style="margin-bottom:14px">${esc(book.error || 'This file could not be processed.')}</p>` : ''}

            ${pct > 0 ? `<div style="max-width:340px;margin-bottom:14px">
              <div class="meter"><i style="width:${pct}%"></i></div>
              <div class="tiny muted" style="margin-top:5px">${pct}% read${book.lastReadAt ? ` · ${esc(fmtRelative(book.lastReadAt))}` : ''}</div></div>` : ''}

            <div class="actions">
              ${ready ? `<a class="btn primary" href="/read/${book.id}" data-link>${pct > 0 ? 'Continue reading' : 'Read now'}</a>
                <a class="btn" href="/api/books/${book.id}/file?download=1">Download</a>`
                : book.status === 'processing' ? '<button class="btn" disabled><span class="spinner"></span> Processing…</button>'
                : book.canDelete ? '<button class="btn primary" data-reprocess>Retry processing</button>' : ''}
              ${book.canDelete ? '<button class="btn danger" data-delete>Delete</button>' : ''}
            </div>

            <div class="actions" style="margin-top:10px">
              <button class="btn small${book.favorite ? ' on' : ''}" data-flag="favorite">${book.favorite ? '★ Favorite' : '☆ Favorite'}</button>
              <button class="btn small${book.want ? ' on' : ''}" data-flag="want">${book.want ? '✓ Want to read' : 'Want to read'}</button>
              <button class="btn small${book.finished ? ' on' : ''}" data-flag="finished">${book.finished ? '✓ Finished' : 'Mark finished'}</button>
            </div>
          </div>
        </div>
      </section>

      <div class="detail-grid">
        <div>
          ${book.description ? `<div class="panel"><h3>About</h3><div class="prose">${esc(book.description)}</div></div>` : ''}
          ${tags.length ? `<div class="panel"><h3>Tags</h3><div class="chipbar">${tags.map((t) => `<a class="tag" href="/library${qs({ tag: t })}" data-link>${esc(t)}</a>`).join('')}</div></div>` : ''}

          ${book.canEdit ? `<div class="panel">
            <h3>Edit metadata <span class="pill violet">Admin</span></h3>
            ${identifyRowHTML('book', book.title, book.kind)}
            <div class="form-grid">
              <label>Title <input data-edit="title" value="${esc(book.title)}"></label>
              <label>Author <input data-edit="author" value="${esc(book.author || '')}"></label>
              <div class="form-row">
                <label>Series <input data-edit="series" value="${esc(book.series || '')}"></label>
                <label>Index <input data-edit="seriesIndex" type="number" step="0.1" value="${book.seriesIndex ?? ''}"></label>
              </div>
              <label>Tags (comma separated) <input data-edit="tags" value="${esc(tags.join(', '))}"></label>
              <label>Language <input data-edit="language" value="${esc(book.language || '')}"></label>
              <label>Description <textarea data-edit="description" rows="4">${esc(book.description || '')}</textarea></label>
              <div class="actions">
                <button class="btn primary" data-save>Save changes</button>
                ${book.seriesId ? `<a class="btn" href="/series/${book.seriesId}${qs({ identify: 1 })}" data-link>Identify the whole series →</a>` : ''}
              </div>
              <p class="tiny muted" style="margin:0">Renaming changes the displayed title only. Downloads keep the original filename.</p>
            </div>
          </div>` : ''}

          ${book.health && book.health.issues && book.health.issues.length ? `<div class="panel">
            <h3 style="color:var(--ember)">Health report</h3>
            <ul class="muted small" style="padding-left:20px;margin:0">${book.health.issues.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>
          </div>` : ''}
        </div>

        <div>
          <div class="panel">
            <h3>Details</h3>
            <dl class="kv">
              <dt>Format</dt><dd>${esc(String(book.format).toUpperCase())} · ${esc(book.kind)}</dd>
              <dt>Size</dt><dd>${esc(fmtBytes(book.size))}</dd>
              ${book.pageCount ? `<dt>${book.kind === 'comic' ? 'Pages' : 'Chapters'}</dt><dd>${book.pageCount}</dd>` : ''}
              <dt>Added</dt><dd>${esc(fmtRelative(book.addedAt))}</dd>
              ${book.lastReadAt ? `<dt>Last read</dt><dd>${esc(fmtRelative(book.lastReadAt))} · ${pct}%</dd>` : ''}
              ${book.originalName ? `<dt>File</dt><dd class="tiny">${esc(book.originalName)}</dd>` : ''}
              <dt>Visibility</dt>
              <dd>${book.canChangeVisibility
                ? `<select data-visibility style="min-height:32px;padding:2px 8px;font-size:13px">
                     <option value="private"${book.visibility === 'private' ? ' selected' : ''}>Private</option>
                     <option value="public"${book.visibility === 'public' ? ' selected' : ''}>Public</option>
                   </select>`
                : esc(book.visibility)}</dd>
              ${book.source === 'public' ? '<dt>Source</dt><dd>Public folder</dd>' : ''}
            </dl>
          </div>

          <div class="panel">
            <h3>Shelves</h3>
            ${shelves.length ? `<div style="display:grid;gap:8px">${shelfList}</div>` : '<p class="muted small" style="margin:0">No shelves yet.</p>'}
            <button class="btn small" data-new-shelf style="margin-top:12px">+ New shelf</button>
          </div>
        </div>
      </div>`;

    bindBookPage(view, book, shelves);
  }

  const TYPES = ['novel', 'light novel', 'web novel', 'manga', 'manhwa', 'manhua', 'comic', 'other'];
  function identifyRowHTML(scope, name, kind) {
    const enabled = !!(state.config && state.config.gemini);
    const def = kind === 'comic' ? 'comic' : 'novel';
    return `<div class="identify-row" data-identify="${scope}" style="margin-bottom:14px">
      <label>Name to identify <input data-id-name value="${esc(name)}"></label>
      <label>Type <select data-id-type>${TYPES.map((t) => `<option value="${t}"${t === def ? ' selected' : ''}>${t}</option>`).join('')}</select></label>
      <button class="btn violet" data-id-run${enabled ? '' : ' disabled'}>✨ Identify</button>
      ${enabled ? '' : '<p class="tiny muted" style="grid-column:1/-1;margin:0">Add <code>GEMINI_API_KEY</code> to .env to enable Identify.</p>'}
    </div>`;
  }

  function bindBookPage(view, book, shelves) {
    view.querySelector('[data-delete]')?.addEventListener('click', async () => {
      if (!(await askConfirm({ title: `Delete “${book.title}”?`, body: 'The file and your progress for it are removed. This cannot be undone.', confirmLabel: 'Delete', danger: true }))) return;
      try {
        const res = await api.del(`/api/books/${book.id}`);
        state.storage = res.storage; renderNavStorage();
        toast('Book deleted', { type: 'success' });
        navigate('/library');
      } catch (e) { toast(e.message, { type: 'error' }); }
    });

    view.querySelector('[data-reprocess]')?.addEventListener('click', async (e) => {
      const done = busy(e.currentTarget, 'Queued');
      try { await api.post(`/api/books/${book.id}/reprocess`); toast('Reprocessing…', { type: 'success' }); setTimeout(refresh, 900); }
      catch (err) { toast(err.message, { type: 'error' }); done(); }
    });

    view.querySelectorAll('[data-flag]').forEach((btn) => btn.addEventListener('click', async () => {
      const flag = btn.dataset.flag;
      const next = !book[flag];
      book[flag] = next;
      btn.classList.toggle('on', next);
      btn.textContent = flag === 'favorite' ? (next ? '★ Favorite' : '☆ Favorite')
        : flag === 'want' ? (next ? '✓ Want to read' : 'Want to read')
        : (next ? '✓ Finished' : 'Mark finished');
      try { const res = await api.post(`/api/books/${book.id}/flags`, { [flag]: next }); Object.assign(book, res.book); }
      catch (e) { toast(e.message, { type: 'error' }); refresh(); }
    }));

    view.querySelector('[data-visibility]')?.addEventListener('change', async (e) => {
      const prev = book.visibility;
      const value = e.target.value;
      try {
        const { book: updated } = await api.patch(`/api/books/${book.id}`, { visibility: value });
        Object.assign(book, updated);
        toast(value === 'public'
          ? (book.approval === 'pending' ? 'Sent for review — an admin will approve it' : 'Now public')
          : 'Now private', { type: 'success' });
        refresh();
      } catch (err) { toast(err.message, { type: 'error' }); e.target.value = prev; }
    });

    view.querySelectorAll('[data-shelf-id]').forEach((cb) => cb.addEventListener('change', async () => {
      const sid = Number(cb.dataset.shelfId);
      const shelf = shelves.find((s) => s.id === sid);
      try {
        if (cb.checked) { await api.post(`/api/shelves/${sid}/books`, { bookId: book.id }); toast(`Added to ${shelf ? shelf.name : 'shelf'}`, { type: 'success' }); }
        else {
          await api.del(`/api/shelves/${sid}/books/${book.id}`);
          toast(`Removed from ${shelf ? shelf.name : 'shelf'}`, {
            type: 'info', duration: 6000,
            action: { label: 'Undo', onClick: async () => {
              try { await api.post(`/api/shelves/${sid}/books`, { bookId: book.id }); cb.checked = true; toast('Restored', { type: 'success' }); }
              catch (e) { toast(e.message, { type: 'error' }); }
            } },
          });
        }
      } catch (e) { toast(e.message, { type: 'error' }); cb.checked = !cb.checked; }
    }));

    view.querySelector('[data-new-shelf]')?.addEventListener('click', async () => {
      const name = await askPrompt({ title: 'New shelf', label: 'Shelf name', placeholder: 'Weekend reads', confirmLabel: 'Create' });
      if (!name) return;
      try {
        const { shelf } = await api.post('/api/shelves', { name });
        await api.post(`/api/shelves/${shelf.id}/books`, { bookId: book.id });
        toast(`Created “${shelf.name}” and added this book`, { type: 'success' });
        refresh();
      } catch (e) { toast(e.message, { type: 'error' }); }
    });

    view.querySelector('[data-save]')?.addEventListener('click', async (e) => {
      const fields = {};
      view.querySelectorAll('[data-edit]').forEach((el) => { fields[el.dataset.edit] = el.value; });
      const done = busy(e.currentTarget, 'Saving…');
      try {
        await api.patch(`/api/books/${book.id}`, fields);
        toast('Saved', { type: 'success' });
        refresh();
      } catch (err) { toast(err.message, { type: 'error' }); done(); }
    });

    const idRow = view.querySelector('[data-identify="book"]');
    idRow?.querySelector('[data-id-run]')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const done = busy(btn, 'Asking Gemini…');
      try {
        const { suggestion } = await api.post(`/api/books/${book.id}/identify`, {
          name: idRow.querySelector('[data-id-name]').value,
          type: idRow.querySelector('[data-id-type]').value,
        });
        const set = (k, v) => { const el = view.querySelector(`[data-edit="${k}"]`); if (el && v !== null && v !== undefined && v !== '') el.value = v; };
        set('title', suggestion.title); set('author', suggestion.author); set('series', suggestion.series);
        set('seriesIndex', suggestion.seriesIndex); set('language', suggestion.language);
        set('description', suggestion.description); set('tags', (suggestion.tags || []).join(', '));
        toast('Suggestions filled — nothing saved yet', { type: 'info', duration: 5000 });
      } catch (err) { toast(err.message, { type: 'error', duration: 5000 }); }
      finally { done(); }
    });
  }

  /* ============================================================== *
   * Series
   * ============================================================== */
  async function renderSeriesList(view) {
    view.innerHTML = skeletonGrid(6);
    const { series } = await api.get('/api/series');
    if (stale()) return;
    setPageTitle('Series');
    view.innerHTML = `
      <div class="page-head"><div><p class="eyebrow">Collections</p><h1>Series</h1></div>
        <span class="muted small">${series.length} series</span></div>
      ${series.length ? `<div class="tilegrid">${series.map((s, i) => `
        <a class="tile" href="/series/${s.id}" data-link style="--tile-a:${i % 2 ? 'rgba(255,176,32,.20)' : 'rgba(139,92,255,.24)'};--tile-b:${i % 3 ? 'rgba(255,77,141,.12)' : 'rgba(76,201,240,.14)'}">
          <b>${esc(s.name)}</b>
          <span>${s.count} ${s.kind === 'comic' ? 'volume' : 'book'}${s.count === 1 ? '' : 's'}${s.author ? ` · ${esc(s.author)}` : ''}</span>
        </a>`).join('')}</div>`
        : `<div class="empty"><h2>No series yet</h2><p>Books are grouped automatically by folder, metadata or file name. Admins can also group them by hand from the library.</p>
           <a class="btn primary" href="/library" data-link style="margin-top:14px">Go to library</a></div>`}`;
  }

  async function renderSeriesDetail(view, id, query = {}) {
    view.innerHTML = `<div class="skeleton" style="height:200px;border-radius:24px"></div>`;
    let data;
    try { data = await api.get(`/api/series/${id}`); }
    catch (e) { if (stale()) return; if (e.status === 404) { view.innerHTML = notFoundHTML('series'); return; } throw e; }
    if (stale()) return;

    const { series: s, books } = data;
    setPageTitle(s.name);
    const tags = tagList(s.tags);

    view.innerHTML = `
      <a class="backlink" href="/series" data-link>← All series</a>
      <div class="page-head">
        <div>
          <p class="eyebrow">${esc(s.kind === 'comic' ? 'Comic series' : 'Book series')}</p>
          <h1>${esc(s.name)}</h1>
          ${s.author ? `<div class="muted">${esc(s.author)}</div>` : ''}
          <div class="muted small" style="margin-top:6px">${books.length} ${s.kind === 'comic' ? 'volume' : 'book'}${books.length === 1 ? '' : 's'}${s.language ? ` · ${esc(s.language)}` : ''}</div>
        </div>
        <div class="mosaic">${books.slice(0, 4).map((b) => `<a href="/book/${b.id}" data-link>${coverHTML(b)}</a>`).join('')}</div>
      </div>

      ${s.description ? `<div class="panel" style="margin-bottom:18px"><div class="prose">${esc(s.description)}</div></div>` : ''}
      ${tags.length ? `<div class="chipbar" style="margin-bottom:18px">${tags.map((t) => `<a class="tag" href="/library${qs({ tag: t })}" data-link>${esc(t)}</a>`).join('')}</div>` : ''}

      ${s.canEdit ? `<div class="panel" style="margin-bottom:18px">
        <h3>Series tools <span class="pill violet">Admin</span></h3>
        ${identifyRowHTML('series', s.name, s.kind)}
        <div data-series-preview></div>
        <details class="disclosure"${query.identify ? ' open' : ''}>
          <summary>Edit series fields</summary>
          <div class="form-grid">
            <label>Name <input data-sedit="name" value="${esc(s.name)}"></label>
            <label>Author <input data-sedit="author" value="${esc(s.author || '')}"></label>
            <label>Tags <input data-sedit="tags" value="${esc(tags.join(', '))}"></label>
            <label>Language <input data-sedit="language" value="${esc(s.language || '')}"></label>
            <label>Description <textarea data-sedit="description" rows="3">${esc(s.description || '')}</textarea></label>
            <div class="actions"><button class="btn primary" data-save-series>Save changes</button></div>
          </div>
        </details>
      </div>` : ''}

      <div class="panel">
        <h3>Volumes</h3>
        ${books.map((b) => `<div class="series-line">
          <span class="idx">${b.seriesIndex != null ? `#${b.seriesIndex}` : '—'}</span>
          <a class="name" href="/book/${b.id}" data-link>${esc(b.title)}</a>
          ${approvalPill(b)}
          <span class="tiny muted nowrap">${esc(String(b.format).toUpperCase())}</span>
          <a class="btn small" href="/read/${b.id}" data-link>Read</a>
          ${s.canEdit ? `<button class="btn small ghost" data-ungroup="${b.id}">Remove</button>` : ''}
        </div>`).join('')}
      </div>`;

    view.querySelector('[data-save-series]')?.addEventListener('click', async (e) => {
      const fields = {};
      view.querySelectorAll('[data-sedit]').forEach((el) => { fields[el.dataset.sedit] = el.value; });
      const done = busy(e.currentTarget, 'Saving…');
      try { await api.patch(`/api/series/${id}`, fields); toast('Saved', { type: 'success' }); refresh(); }
      catch (err) { toast(err.message, { type: 'error' }); done(); }
    });

    view.querySelectorAll('[data-ungroup]').forEach((btn) => btn.addEventListener('click', async () => {
      try {
        await api.post('/api/series/ungroup', { bookIds: [Number(btn.dataset.ungroup)] });
        toast('Removed from series', { type: 'success' });
        if (books.length <= 1) navigate('/series'); else refresh();
      } catch (e) { toast(e.message, { type: 'error' }); }
    }));

    const idRow = view.querySelector('[data-identify="series"]');
    const runIdentify = async (btn) => {
      const done = busy(btn, 'Identifying series…');
      try {
        const res = await api.post(`/api/series/${id}/identify`, {
          name: idRow.querySelector('[data-id-name]').value,
          type: idRow.querySelector('[data-id-type]').value,
        });
        renderSeriesPreview(view.querySelector('[data-series-preview]'), id, res);
        toast(`Identified ${res.rows.filter((r) => r.found).length} of ${res.rows.length} books — review before applying`, { type: 'info', duration: 5000 });
      } catch (e) { toast(e.message, { type: 'error', duration: 5000 }); }
      finally { done(); }
    };
    idRow?.querySelector('[data-id-run]')?.addEventListener('click', (e) => runIdentify(e.currentTarget));
    if (query.identify && idRow && state.config && state.config.gemini) {
      const btn = idRow.querySelector('[data-id-run]');
      if (btn) runIdentify(btn);
    }
  }

  function renderSeriesPreview(host, seriesId, res) {
    if (!host) return;
    const f = res.series || {};
    host.innerHTML = `
      <div class="panel" style="background:var(--panel-2);margin-top:12px">
        <h3>Preview <span class="pill info">Nothing saved yet</span></h3>
        <div class="form-grid">
          <div class="form-row">
            <label>Series name <input data-sf="name" value="${esc(f.name || '')}"></label>
            <label>Language <input data-sf="language" value="${esc(f.language || '')}"></label>
          </div>
          <label>Author <input data-sf="author" value="${esc(f.author || '')}"></label>
          <label>Tags <input data-sf="tags" value="${esc((f.tags || []).join(', '))}"></label>
          <label>Description <textarea data-sf="description" rows="3">${esc(f.description || '')}</textarea></label>
        </div>

        <div class="actions" style="margin:14px 0 10px">
          <label class="inline-field" style="color:var(--text)">
            <input type="checkbox" data-rename> <strong>Also rename books</strong>
          </label>
          <span class="spacer"></span>
          <button class="btn small ghost" data-check-all>Tick all</button>
          <button class="btn small ghost" data-check-none>Untick all</button>
        </div>

        <div class="tablewrap">
          <table class="rows">
            <thead><tr><th class="ck"></th><th>Current</th><th>Suggested title</th><th class="idx">#</th></tr></thead>
            <tbody>
              ${res.rows.map((r) => `<tr data-row="${r.bookId}" class="${r.found ? '' : 'off'}">
                <td class="ck"><input type="checkbox" data-use${r.found ? ' checked' : ''}></td>
                <td class="oldname">${esc(r.oldTitle)}${r.oldIndex != null ? ` <span class="dim">#${r.oldIndex}</span>` : ''}</td>
                <td><input type="text" data-title value="${esc(r.title || '')}" placeholder="${r.found ? '' : 'not identified'}"></td>
                <td class="idx"><input type="number" step="0.1" data-index value="${r.index ?? ''}"></td>
              </tr>`).join('')}
            </tbody>
          </table>
        </div>

        <div class="actions" style="margin-top:14px">
          <button class="btn primary" data-apply>Apply to series</button>
          <button class="btn" data-cancel>Cancel</button>
          <span class="tiny muted">Series fields go on every book and are locked against reprocessing.</span>
        </div>
      </div>`;

    const syncRow = (tr) => tr.classList.toggle('off', !tr.querySelector('[data-use]').checked);
    host.querySelectorAll('[data-use]').forEach((cb) => cb.addEventListener('change', () => syncRow(cb.closest('tr'))));
    host.querySelector('[data-check-all]').onclick = () => host.querySelectorAll('[data-use]').forEach((cb) => { cb.checked = true; syncRow(cb.closest('tr')); });
    host.querySelector('[data-check-none]').onclick = () => host.querySelectorAll('[data-use]').forEach((cb) => { cb.checked = false; syncRow(cb.closest('tr')); });
    host.querySelector('[data-cancel]').onclick = () => { host.innerHTML = ''; };

    host.querySelector('[data-apply]').addEventListener('click', async (e) => {
      const seriesFields = {};
      host.querySelectorAll('[data-sf]').forEach((el) => { seriesFields[el.dataset.sf] = el.value; });
      const renameBooks = host.querySelector('[data-rename]').checked;
      const rows = [];
      host.querySelectorAll('[data-row]').forEach((tr) => {
        if (!tr.querySelector('[data-use]').checked) return;
        const idx = tr.querySelector('[data-index]').value;
        rows.push({
          bookId: Number(tr.dataset.row),
          title: tr.querySelector('[data-title]').value,
          index: idx === '' ? null : Number(idx),
        });
      });
      const done = busy(e.currentTarget, 'Applying…');
      try {
        const out = await api.post(`/api/series/${seriesId}/identify/apply`, { seriesFields, rows, renameBooks });
        toast(`Applied to ${out.books} book${out.books === 1 ? '' : 's'}${renameBooks ? `, renamed ${out.renamed}` : ''}`, { type: 'success' });
        host.innerHTML = '';
        refresh();
      } catch (err) { toast(err.message, { type: 'error', duration: 5000 }); done(); }
    });
  }

  /* ============================================================== *
   * Shelves
   * ============================================================== */
  async function renderShelves(view) {
    view.innerHTML = skeletonGrid(4);
    const { shelves } = await api.get('/api/shelves');
    if (stale()) return;
    setPageTitle('Shelves');
    view.innerHTML = `
      <div class="page-head"><div><p class="eyebrow">Your collections</p><h1>Shelves</h1></div>
        <button class="btn primary" data-new-shelf>+ New shelf</button></div>
      ${shelves.length ? `<div class="tilegrid">${shelves.map((s, i) => `
        <a class="tile" href="/shelves/${s.id}" data-link style="--tile-a:${i % 2 ? 'rgba(76,201,240,.20)' : 'rgba(47,217,160,.20)'};--tile-b:rgba(139,92,255,.12)">
          <b>${esc(s.name)}</b><span>${s.count} book${s.count === 1 ? '' : 's'}</span></a>`).join('')}</div>`
        : `<div class="empty"><h2>No shelves yet</h2><p>Shelves are your own collections — “Weekend reads”, “Reference”, anything you like.</p>
           <button class="btn primary" data-new-shelf style="margin-top:14px">Create your first shelf</button></div>`}`;
    view.querySelectorAll('[data-new-shelf]').forEach((b) => b.addEventListener('click', createShelfFlow));
  }

  async function renderShelfDetail(view, shelfId) {
    view.innerHTML = skeletonGrid(8);
    const [{ shelves }, data] = await Promise.all([
      api.get('/api/shelves'),
      api.get(`/api/books${qs({ shelf: shelfId, limit: 200 })}`),
    ]);
    if (stale()) return;
    const shelf = shelves.find((s) => s.id === shelfId);
    if (!shelf) { view.innerHTML = notFoundHTML('shelf'); return; }
    setPageTitle(shelf.name);

    view.innerHTML = `
      <a class="backlink" href="/shelves" data-link>← All shelves</a>
      <div class="page-head">
        <div><p class="eyebrow">Shelf</p><h1>${esc(shelf.name)}</h1>
          <div class="muted small">${data.total} book${data.total === 1 ? '' : 's'}</div></div>
        <div class="actions">
          <button class="btn" data-rename>Rename</button>
          <button class="btn danger" data-delete>Delete shelf</button>
        </div>
      </div>
      ${data.items.length ? bookGrid(data.items)
        : `<div class="empty"><h2>This shelf is empty</h2><p>Open any book and tick this shelf to add it.</p>
           <a class="btn primary" href="/library" data-link style="margin-top:14px">Find books</a></div>`}`;

    view.querySelector('[data-rename]').addEventListener('click', async () => {
      const name = await askPrompt({ title: 'Rename shelf', label: 'Shelf name', value: shelf.name, confirmLabel: 'Rename' });
      if (!name || name === shelf.name) return;
      try { await api.patch(`/api/shelves/${shelf.id}`, { name }); toast('Renamed', { type: 'success' }); refresh(); }
      catch (e) { toast(e.message, { type: 'error' }); }
    });
    view.querySelector('[data-delete]').addEventListener('click', async () => {
      if (!(await askConfirm({ title: `Delete shelf “${shelf.name}”?`, body: 'The books stay in your library.', confirmLabel: 'Delete shelf', danger: true }))) return;
      try { await api.del(`/api/shelves/${shelf.id}`); toast('Shelf deleted', { type: 'success' }); navigate('/shelves'); }
      catch (e) { toast(e.message, { type: 'error' }); }
    });
  }

  async function createShelfFlow() {
    const name = await askPrompt({ title: 'New shelf', label: 'Shelf name', placeholder: 'Weekend reads', confirmLabel: 'Create' });
    if (!name) return;
    try { await api.post('/api/shelves', { name }); toast('Shelf created', { type: 'success' }); refresh(); }
    catch (e) { toast(e.message, { type: 'error' }); }
  }

  /* ============================================================== *
   * Admin — review queue
   * ============================================================== */
  async function renderAdmin(view) {
    if (!state.user || !state.user.isAdmin) {
      view.innerHTML = `<div class="empty"><h2>Admin only</h2><p>This area is for the administrator account.</p>
        <a class="btn primary" href="/" data-link style="margin-top:14px">Back home</a></div>`;
      return;
    }
    view.innerHTML = `<div class="skeleton" style="height:120px;border-radius:20px"></div>`;
    const { items, stats } = await api.get('/api/admin/queue');
    if (stale()) return;
    setPageTitle('Review queue');
    setAdminCount(items.length);

    view.innerHTML = `
      <div class="page-head">
        <div><p class="eyebrow">Administration</p><h1>Review queue</h1>
          <div class="muted small">Public uploads appear here before anyone else can see them.</div></div>
        <button class="btn" data-reload>Refresh</button>
      </div>

      <div class="statbar">
        <div class="stat" style="--accent-line:var(--rose)"><b data-queue-count>${items.length}</b><span>Waiting for review</span></div>
        <div class="stat" style="--accent-line:var(--violet)"><b>${stats.users}</b><span>Users</span></div>
        <div class="stat" style="--accent-line:var(--ember)"><b>${stats.books}</b><span>Books total</span></div>
        <div class="stat" style="--accent-line:var(--jade)"><b>${stats.publicBooks}</b><span>Public-folder books</span></div>
        <div class="stat" style="--accent-line:var(--danger)"><b>${stats.failed}</b><span>Failed imports</span></div>
        <div class="stat" style="--accent-line:var(--sky)"><b>${fmtBytes(stats.bytes)}</b><span>On disk</span></div>
      </div>

      <div data-queue>${items.length ? items.map(queueItemHTML).join('') : emptyQueueHTML()}</div>`;

    view.querySelector('[data-reload]').addEventListener('click', refresh);
    bindQueue(view);
  }

  const emptyQueueHTML = () => `<div class="empty"><h2>Queue is clear</h2><p>Nothing is waiting for approval. New public uploads will show up here.</p></div>`;

  function queueItemHTML(b) {
    return `<div class="queue-item" data-queue-item="${b.id}">
      <a href="/book/${b.id}" data-link>${coverHTML(b)}</a>
      <div style="min-width:0">
        <a href="/book/${b.id}" data-link style="font-weight:600;display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(b.title)}</a>
        <div class="muted small">${esc(b.author || 'Unknown author')} · uploaded by <strong>${esc(b.uploader)}</strong></div>
        <div class="tiny dim" style="margin-top:3px">${esc(String(b.format).toUpperCase())} · ${esc(fmtBytes(b.size))} · ${esc(fmtRelative(b.addedAt))}${b.status !== 'ready' ? ` · <span style="color:var(--ember)">${esc(b.status)}</span>` : ''}</div>
      </div>
      <div class="queue-actions">
        <a class="btn small" href="/book/${b.id}" data-link>Preview</a>
        <button class="btn small jade" data-approve="${b.id}">Approve</button>
        <button class="btn small" data-reject-toggle="${b.id}">Reject</button>
        <button class="btn small danger" data-delete="${b.id}">Delete</button>
      </div>
      <div class="reject-box" data-reject-box="${b.id}" hidden>
        <input placeholder="Reason shown to the uploader" data-reason="${b.id}" maxlength="1000">
        <button class="btn small danger-solid" data-reject="${b.id}">Send rejection</button>
      </div>
    </div>`;
  }

  function bindQueue(view) {
    const remove = (id) => {
      const el = view.querySelector(`[data-queue-item="${id}"]`);
      if (!el) return;
      el.classList.add('gone');
      setTimeout(() => {
        el.remove();
        const host = view.querySelector('[data-queue]');
        const left = host ? host.querySelectorAll('[data-queue-item]').length : 0;
        const counter = view.querySelector('[data-queue-count]');
        if (counter) counter.textContent = String(left);
        setAdminCount(left);
        if (host && !left) host.innerHTML = emptyQueueHTML();
      }, 300);
    };

    view.querySelectorAll('[data-approve]').forEach((btn) => btn.addEventListener('click', async () => {
      const id = Number(btn.dataset.approve);
      const done = busy(btn, '…');
      try { await api.post(`/api/admin/books/${id}/approve`); toast('Approved — now visible to everyone', { type: 'success' }); remove(id); }
      catch (e) { toast(e.message, { type: 'error' }); done(); }
    }));

    view.querySelectorAll('[data-reject-toggle]').forEach((btn) => btn.addEventListener('click', () => {
      const box = view.querySelector(`[data-reject-box="${btn.dataset.rejectToggle}"]`);
      if (!box) return;
      box.hidden = !box.hidden;
      if (!box.hidden) box.querySelector('input').focus();
    }));

    view.querySelectorAll('[data-reject]').forEach((btn) => btn.addEventListener('click', async () => {
      const id = Number(btn.dataset.reject);
      const input = view.querySelector(`[data-reason="${id}"]`);
      const reason = (input.value || '').trim();
      if (!reason) { toast('Please give a reason', { type: 'error' }); input.focus(); return; }
      const done = busy(btn, '…');
      try { await api.post(`/api/admin/books/${id}/reject`, { reason }); toast('Rejected — the uploader can see your reason', { type: 'info' }); remove(id); }
      catch (e) { toast(e.message, { type: 'error' }); done(); }
    }));

    view.querySelectorAll('[data-delete]').forEach((btn) => btn.addEventListener('click', async () => {
      const id = Number(btn.dataset.delete);
      if (!(await askConfirm({ title: 'Delete this upload?', body: 'The file is removed for its owner too. This cannot be undone.', confirmLabel: 'Delete', danger: true }))) return;
      const done = busy(btn, '…');
      try { await api.del(`/api/books/${id}`); toast('Upload deleted', { type: 'success' }); remove(id); }
      catch (e) { toast(e.message, { type: 'error' }); done(); }
    }));
  }

  /* ============================================================== *
   * Upload dialog
   * ============================================================== */
  async function filesFromDrop(dt) {
    const entries = Array.from(dt.items || [])
      .map((i) => (i.kind === 'file' && i.webkitGetAsEntry ? i.webkitGetAsEntry() : null))
      .filter(Boolean);
    if (!entries.length) return Array.from(dt.files || []);
    const out = [];
    const readAll = (reader) => new Promise((resolve, reject) => {
      const all = [];
      const next = () => reader.readEntries((batch) => { if (!batch.length) resolve(all); else { all.push(...batch); next(); } }, reject);
      next();
    });
    const walk = async (entry, prefix) => {
      if (entry.isFile) {
        const file = await new Promise((res, rej) => entry.file(res, rej));
        file._path = prefix + entry.name;
        out.push(file);
      } else if (entry.isDirectory) {
        for (const child of await readAll(entry.createReader())) await walk(child, `${prefix}${entry.name}/`);
      }
    };
    for (const e of entries) await walk(e, '');
    return out;
  }

  function updateUploadHint(visibility) {
    const hint = document.getElementById('upload-hint');
    if (!hint) return;
    const isAdmin = !!(state.user && state.user.isAdmin);
    if (visibility === 'public' && !isAdmin) {
      hint.hidden = false;
      hint.className = 'notice warn';
      hint.textContent = 'Public uploads go to the review queue. Only you can see them until an admin approves.';
    } else if (visibility === 'public') {
      hint.hidden = false;
      hint.className = 'notice';
      hint.textContent = 'As admin, your public uploads are published immediately.';
    } else {
      hint.hidden = true;
    }
  }

  function openUpload() {
    const dialog = document.getElementById('upload-dialog');
    const dropzone = document.getElementById('dropzone');
    const fileInput = document.getElementById('file-input');
    const folderInput = document.getElementById('folder-input');
    const folderPick = document.getElementById('folder-pick');
    const list = document.getElementById('upload-list');
    const visibility = document.getElementById('upload-visibility');
    if (!dialog || !dropzone || !fileInput || !list || !visibility) return;

    list.innerHTML = '';
    fileInput.value = '';
    if (folderInput) folderInput.value = '';
    visibility.value = 'private';
    updateUploadHint('private');

    if (!uploadBound) {
      uploadBound = true;
      visibility.addEventListener('change', () => updateUploadHint(visibility.value));
      fileInput.addEventListener('change', () => {
        const files = Array.from(fileInput.files);
        fileInput.value = '';
        if (files.length) handleUploadFiles(files, list, visibility, dialog);
      });
      if (folderInput && folderPick) {
        folderPick.addEventListener('click', () => folderInput.click());
        folderInput.addEventListener('change', () => {
          const files = Array.from(folderInput.files);
          folderInput.value = '';
          if (files.length) handleUploadFiles(files, list, visibility, dialog);
        });
      }
      ['dragenter', 'dragover'].forEach((ev) => dropzone.addEventListener(ev, (e) => { e.preventDefault(); dropzone.classList.add('over'); }));
      dropzone.addEventListener('dragleave', () => dropzone.classList.remove('over'));
      dropzone.addEventListener('drop', async (e) => {
        e.preventDefault();
        dropzone.classList.remove('over');
        const files = await filesFromDrop(e.dataTransfer);
        if (files.length) handleUploadFiles(files, list, visibility, dialog);
      });
    }
    if (!dialog.open) dialog.showModal();
  }

  const UPLOAD_EXT = /\.(epub|pdf|mobi|azw3?|fb2|zip|txt|html?|cbz|cbr|cb7|cbt)$/i;
  const UPLOAD_BATCH = 20;

  async function handleUploadFiles(files, list, visibility, dialog) {
    const arr = files.filter((f) => UPLOAD_EXT.test(f.name));
    const skipped = files.length - arr.length;
    if (!arr.length) { toast('No supported files found', { type: 'error' }); return; }
    if (skipped) toast(`Skipped ${skipped} unsupported file${skipped === 1 ? '' : 's'}`);

    const items = arr.map((f) => {
      const li = document.createElement('li');
      const shown = f._path || f.webkitRelativePath || f.name;
      li.innerHTML = `<span class="fname" title="${esc(shown)}">${esc(shown)}</span>
        <span class="dim tiny nowrap">${esc(fmtBytes(f.size))}</span>
        <span data-state class="tiny nowrap" style="color:var(--muted)">Queued</span>`;
      list.appendChild(li);
      return li;
    });
    const mark = (li, text, color, title = '') => {
      const s = li && li.querySelector('[data-state]');
      if (!s) return;
      s.textContent = text; s.style.color = color; s.title = title;
    };

    let ok = 0, fail = 0, pending = 0;
    for (let start = 0; start < arr.length; start += UPLOAD_BATCH) {
      const batch = arr.slice(start, start + UPLOAD_BATCH);
      const rows = items.slice(start, start + UPLOAD_BATCH);
      try {
        const res = await api.upload(batch, {
          visibility: visibility.value,
          onProgress: (frac) => rows.forEach((li) => mark(li, `${Math.round(frac * 100)}%`, 'var(--muted)')),
        });
        if (res.storage) { state.storage = res.storage; renderNavStorage(); }
        res.results.forEach((r, i) => {
          if (r.ok) {
            ok++;
            if (r.pending) { pending++; mark(rows[i], 'In review', 'var(--rose)'); }
            else mark(rows[i], r.duplicate ? 'Already here' : 'Done', 'var(--jade)');
          } else { fail++; mark(rows[i], 'Failed', 'var(--danger)', r.error || ''); }
        });
      } catch (e) {
        fail += batch.length;
        rows.forEach((li) => mark(li, 'Failed', 'var(--danger)', e.message || ''));
        toast(e.message || 'Upload failed', { type: 'error' });
        if (e.status === 413 || e.status === 401) {
          items.slice(start + UPLOAD_BATCH).forEach((li) => mark(li, 'Skipped', 'var(--danger)'));
          fail += arr.length - (start + UPLOAD_BATCH);
          break;
        }
      }
    }

    if (fail === 0) {
      toast(pending ? `${ok} uploaded · ${pending} awaiting review` : `Uploaded ${ok} file${ok === 1 ? '' : 's'}`, { type: 'success' });
      setTimeout(() => { if (dialog.open) dialog.close(); refresh(); }, 1300);
    } else {
      toast(`${ok} uploaded, ${fail} failed`, { type: 'error', duration: 5000 });
      refresh();
    }
  }

  /* ============================================================== *
   * Account dialog
   * ============================================================== */
  function openAccount() {
    const dialog = document.getElementById('account-dialog');
    if (!dialog) return;
    const user = state.user || {};
    const s = state.storage;
    const storageLine = s ? (s.quota > 0 ? `${fmtBytes(s.used)} of ${fmtBytes(s.quota)} used` : `${fmtBytes(s.used)} stored`) : '';
    const pct = s && s.quota > 0 ? Math.min(1, s.used / s.quota) : 0;

    dialog.innerHTML = `
      <h2>Account</h2>
      <div style="display:flex;align-items:center;gap:14px">
        <div style="width:46px;height:46px;border-radius:14px;display:grid;place-items:center;font:700 20px/1 var(--font-display);
          background:linear-gradient(135deg,var(--violet),var(--rose));color:#fff">${esc((user.username || '?').charAt(0).toUpperCase())}</div>
        <div>
          <div style="font-weight:650">${esc(user.username || '')} ${user.isAdmin ? '<span class="pill violet">Admin</span>' : ''}</div>
          ${storageLine ? `<div class="muted small">${esc(storageLine)}</div>` : ''}
        </div>
      </div>
      ${s && s.quota > 0 ? `<div class="meter${pct > .85 ? ' hot' : ''}"><i style="width:${(pct * 100).toFixed(1)}%"></i></div>` : ''}

      ${user.isAdmin
        ? `<p class="notice">The admin password lives in <code>.env</code> (<code>ADMIN_PASSWORD</code>). Change it there and restart — every admin session is signed out automatically.</p>`
        : `<details class="disclosure"><summary>Change password</summary>
            <form data-password class="form-grid">
              <label>Current password <input type="password" name="current" autocomplete="current-password" required></label>
              <label>New password <input type="password" name="next" autocomplete="new-password" required></label>
              <p class="error" data-error style="margin:0"></p>
              <button class="btn primary" type="submit">Update password</button>
            </form>
          </details>`}

      ${state.config && state.config.opds ? `<details class="disclosure"><summary>OPDS catalog</summary>
        <p class="muted small" style="margin:10px 0 6px">Point KOReader, Moon+ Reader or Librera at this URL and log in with your usual username and password:</p>
        <code class="mono small" style="display:block;padding:9px 12px;background:var(--panel-2);border:1px solid var(--line);border-radius:10px;overflow-wrap:anywhere">${esc(location.origin + '/opds')}</code>
      </details>` : ''}

      <div class="actions">
        <button class="btn" data-theme>Toggle theme</button>
        <span class="spacer"></span>
        <button class="btn danger" data-logout>Log out</button>
      </div>
      <form method="dialog"><button class="btn block">Close</button></form>`;

    dialog.querySelector('[data-theme]').addEventListener('click', () => document.getElementById('theme-toggle').click());
    dialog.querySelector('[data-logout]').addEventListener('click', async () => { dialog.close(); await ctx.logout(); });

    const pwForm = dialog.querySelector('[data-password]');
    pwForm?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(pwForm);
      const btn = pwForm.querySelector('button[type="submit"]');
      const err = pwForm.querySelector('[data-error]');
      const done = busy(btn, 'Updating…');
      err.textContent = '';
      try {
        await api.post('/api/auth/password', { current: String(fd.get('current') || ''), next: String(fd.get('next') || '') });
        pwForm.reset();
        toast('Password updated — other devices were signed out', { type: 'success' });
      } catch (e2) { err.textContent = e2.message; }
      finally { done(); }
    });

    if (!dialog.open) dialog.showModal();
  }

  /* ============================================================== *
   * Router entry
   * ============================================================== */
  async function render(route, isStale = () => false) {
    clearInterval(pollTimer);
    stale = isStale;
    const view = document.getElementById('view');
    if (!view) return;
    if (route.name !== 'library') { selectMode = false; selected.clear(); }

    try {
      switch (route.name) {
        case 'home':          await renderHome(view); break;
        case 'library':       await renderLibrary(view, route.query || {}); break;
        case 'book':          await renderBookPage(view, route.params.id); break;
        case 'series':        await renderSeriesList(view); break;
        case 'series-detail': await renderSeriesDetail(view, route.params.id, route.query || {}); break;
        case 'shelves':       await renderShelves(view); break;
        case 'shelf':         await renderShelfDetail(view, route.params.id); break;
        case 'admin':         await renderAdmin(view); break;
        default:              view.innerHTML = notFoundHTML();
      }
    } catch (e) {
      if (stale() || e.status === 401) return;
      console.error('[dashboard]', e);
      view.innerHTML = errorHTML(e);
      bindRetry(view);
    }
  }

  return { render, openUpload, openAccount };
}