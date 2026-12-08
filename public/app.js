'use strict';

/* ================================================================
 * Novel Read — SPA shell
 *   • API client (fetch + upload with progress)
 *   • URL router with render tokens and scroll restoration
 *   • Auth, theme, toast (with undo action), confirm / prompt dialogs
 *   • Bridge between dashboard.js and reader.js
 * ================================================================ */

import { initDashboard } from './dashboard.js';
import { initReader } from './reader.js';

export const state = { user: null, storage: null, config: null, book: null };

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ------------------------------------------------------------------ *
 * API
 * ------------------------------------------------------------------ */
export class ApiError extends Error {
  constructor(status, message) { super(message); this.name = 'ApiError'; this.status = status; }
}

async function request(method, path, body) {
  const opts = { method, credentials: 'same-origin', headers: { Accept: 'application/json' } };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  let res;
  try { res = await fetch(path, opts); }
  catch { throw new ApiError(0, 'Network error — check your connection'); }

  if (res.status === 401 && !path.startsWith('/api/auth/')) {
    state.user = null; state.storage = null;
    showAuth();
    toast('Your session expired. Please log in again.', { type: 'error' });
    throw new ApiError(401, 'Session expired');
  }
  const text = await res.text();
  let data = null;
  if (text) { try { data = JSON.parse(text); } catch { data = { error: text }; } }
  if (!res.ok) throw new ApiError(res.status, (data && data.error) || `Request failed (${res.status})`);
  return data;
}

export const api = {
  get: (p) => request('GET', p),
  post: (p, b) => request('POST', p, b),
  put: (p, b) => request('PUT', p, b),
  patch: (p, b) => request('PATCH', p, b),
  del: (p) => request('DELETE', p),

  upload(files, { visibility = 'private', onProgress, signal } = {}) {
    return new Promise((resolve, reject) => {
      const form = new FormData();
      form.append('paths', JSON.stringify(files.map((f) => f._path || f.webkitRelativePath || '')));
      for (const f of files) form.append('files', f);
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `/api/upload?visibility=${encodeURIComponent(visibility)}`);
      xhr.withCredentials = true;
      xhr.responseType = 'json';
      if (onProgress) xhr.upload.addEventListener('progress', (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); });
      xhr.addEventListener('load', () => {
        const data = xhr.response;
        if (xhr.status >= 200 && xhr.status < 300 && data) resolve(data);
        else reject(new ApiError(xhr.status, (data && data.error) || `Upload failed (${xhr.status})`));
      });
      xhr.addEventListener('error', () => reject(new ApiError(0, 'Network error during upload')));
      xhr.addEventListener('abort', () => reject(new ApiError(0, 'Upload cancelled')));
      if (signal) signal.addEventListener('abort', () => xhr.abort(), { once: true });
      xhr.send(form);
    });
  },
};

/* ------------------------------------------------------------------ *
 * Toast (with an optional undo action)
 * ------------------------------------------------------------------ */
let toastTimer = 0;
export function toast(message, { type = 'info', duration = 3600, action = null } = {}) {
  const el = document.getElementById('toast');
  const txt = document.getElementById('toast-text');
  const btn = document.getElementById('toast-action');
  if (!el || !txt) return;
  txt.textContent = message;
  el.className = `toast show ${type}`;
  if (btn) {
    if (action && action.label) {
      btn.hidden = false;
      btn.textContent = action.label;
      btn.onclick = () => { el.classList.remove('show'); action.onClick?.(); };
    } else { btn.hidden = true; btn.onclick = null; }
  }
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), duration);
}

/* ------------------------------------------------------------------ *
 * Confirm / prompt dialogs
 * ------------------------------------------------------------------ */
export function confirmDialog({ title = 'Are you sure?', body = '', confirmLabel = 'Confirm', danger = false } = {}) {
  const d = document.getElementById('confirm-dialog');
  if (!d) return Promise.resolve(window.confirm(title));
  d.innerHTML = `
    <h2>${esc(title)}</h2>
    ${body ? `<p class="muted" style="margin:0">${esc(body)}</p>` : ''}
    <div class="actions end">
      <button class="btn" data-no>Cancel</button>
      <button class="btn ${danger ? 'danger-solid' : 'primary'}" data-yes>${esc(confirmLabel)}</button>
    </div>`;
  return new Promise((resolve) => {
    const done = (v) => { if (d.open) d.close(); resolve(v); };
    d.querySelector('[data-no]').onclick = () => done(false);
    d.querySelector('[data-yes]').onclick = () => done(true);
    d.onclose = () => resolve(false);
    d.showModal();
    d.querySelector('[data-yes]').focus();
  });
}

export function promptDialog({ title = 'Name', label = '', value = '', placeholder = '', confirmLabel = 'Save' } = {}) {
  const d = document.getElementById('prompt-dialog');
  if (!d) return Promise.resolve(window.prompt(title, value));
  d.innerHTML = `
    <h2>${esc(title)}</h2>
    <form data-form>
      <label>${esc(label)}<input name="v" value="${esc(value)}" placeholder="${esc(placeholder)}" autocomplete="off" required></label>
      <p class="error" data-err style="margin-top:8px"></p>
      <div class="actions end" style="margin-top:14px">
        <button type="button" class="btn" data-no>Cancel</button>
        <button type="submit" class="btn primary">${esc(confirmLabel)}</button>
      </div>
    </form>`;
  return new Promise((resolve) => {
    const form = d.querySelector('[data-form]');
    const input = form.querySelector('input');
    const done = (v) => { if (d.open) d.close(); resolve(v); };
    d.querySelector('[data-no]').onclick = () => done(null);
    d.onclose = () => resolve(null);
    form.onsubmit = (e) => {
      e.preventDefault();
      const v = input.value.trim();
      if (!v) { d.querySelector('[data-err]').textContent = 'Please enter a value'; return; }
      done(v);
    };
    d.showModal();
    input.focus(); input.select();
  });
}

/* ------------------------------------------------------------------ *
 * Top progress bar
 * ------------------------------------------------------------------ */
function progressEl() {
  let el = document.getElementById('nrw-progress');
  if (!el) { el = document.createElement('div'); el.id = 'nrw-progress'; document.body.appendChild(el); }
  return el;
}
let progressHide = 0;
function startProgress() {
  const el = progressEl();
  clearTimeout(progressHide);
  el.style.transition = 'none'; el.style.opacity = '1'; el.style.width = '0';
  void el.offsetWidth;
  el.style.transition = 'width .35s ease, opacity .4s ease';
  el.style.width = '72%';
}
function finishProgress() {
  const el = progressEl();
  el.style.width = '100%';
  clearTimeout(progressHide);
  progressHide = setTimeout(() => {
    el.style.opacity = '0';
    progressHide = setTimeout(() => { el.style.width = '0'; }, 450);
  }, 160);
}

/* ------------------------------------------------------------------ *
 * Router
 * ------------------------------------------------------------------ */
const ROUTES = [
  ['home',          /^\/$/],
  ['library',       /^\/library$/],
  ['book',          /^\/book\/(\d+)$/],
  ['read',          /^\/read\/(\d+)$/],
  ['series',        /^\/series$/],
  ['series-detail', /^\/series\/(\d+)$/],
  ['shelves',       /^\/shelves$/],
  ['shelf',         /^\/shelves\/(\d+)$/],
  ['admin',         /^\/admin$/],
];

export function parseRoute(href = location.href) {
  const url = new URL(href, location.origin);
  const path = url.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/';
  const query = Object.fromEntries(url.searchParams);
  for (const [name, re] of ROUTES) {
    const m = re.exec(path);
    if (m) return { name, params: { id: m[1] ? Number(m[1]) : null }, query, path, search: url.search };
  }
  return { name: 'notfound', params: {}, query, path, search: url.search };
}

let currentRoute = parseRoute();
let renderToken = 0;
let entrySeq = 0;
let readerPushed = false;

function navKey(route) {
  if (route.name === 'library') {
    if (route.query.kind === 'comic') return 'comics';
    if (route.query.filter === 'favorites') return 'favorites';
    return 'library';
  }
  if (route.name === 'series-detail') return 'series';
  if (route.name === 'shelf') return 'shelves';
  if (route.name === 'book' || route.name === 'read') return 'library';
  return route.name;
}

function updateNav(route) {
  const key = navKey(route);
  document.querySelectorAll('.nav a[data-nav]').forEach((a) => a.classList.toggle('active', a.dataset.nav === key));
  const admin = document.getElementById('nav-admin');
  if (admin) admin.hidden = !(state.user && state.user.isAdmin);
}

function syncSearch(route) {
  const search = document.getElementById('search');
  if (!search || document.activeElement === search) return;
  const q = route.name === 'library' ? route.query.q || '' : '';
  if (search.value !== q) search.value = q;
}

const TITLES = {
  home: 'Home', library: 'Library', series: 'Series', 'series-detail': 'Series',
  shelves: 'Shelves', shelf: 'Shelf', admin: 'Review queue', book: 'Book', read: 'Reading', notfound: 'Not found',
};
function setTitle(route) { document.title = `${TITLES[route.name] || 'Novel Read'} · Novel Read`; }
export function setPageTitle(title) { document.title = title ? `${title} · Novel Read` : 'Novel Read'; }

function saveScroll() {
  try {
    const st = history.state && typeof history.state === 'object' ? history.state : {};
    history.replaceState({ ...st, scroll: window.scrollY }, '', location.href);
  } catch { /* ignore */ }
}

export function navigate(path, { replace = false } = {}) {
  const url = new URL(path, location.origin);
  const next = url.pathname + url.search;
  const target = parseRoute(url.href);
  saveScroll();

  if (next === location.pathname + location.search) { renderRoute({ restoreScroll: true }); return; }

  const st = { nrw: ++entrySeq, scroll: 0 };
  if (replace) history.replaceState(st, '', next);
  else {
    history.pushState(st, '', next);
    if (target.name === 'read' && currentRoute.name !== 'read') readerPushed = true;
  }
  renderRoute();
}

function refresh() { navigate(location.pathname + location.search, { replace: true }); }

/* ------------------------------------------------------------------ *
 * Theme
 * ------------------------------------------------------------------ */
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', theme === 'light' ? '#F4EEE2' : '#08070f');
  try { localStorage.setItem('nrw-theme', theme); } catch { /* ignore */ }
}

/* ------------------------------------------------------------------ *
 * Auth UI
 * ------------------------------------------------------------------ */
let authMode = 'login';
const authRefs = { form: null, error: null, submitBtn: null, switchBtn: null };

function applyAuthMode() {
  const { submitBtn, switchBtn } = authRefs;
  if (submitBtn) submitBtn.textContent = authMode === 'login' ? 'Log in' : 'Create account';
  if (switchBtn) {
    switchBtn.textContent = authMode === 'login' ? 'Create an account' : 'Already have an account? Log in';
    switchBtn.hidden = !!state.config && state.config.registration !== 'open';
  }
}

function showAuth() {
  const shell = document.getElementById('shell');
  const reader = document.getElementById('reader');
  if (shell) shell.hidden = true;
  if (reader) reader.hidden = true;
  document.body.style.overflow = '';
  document.getElementById('auth').hidden = false;
  authMode = 'login';
  authRefs.form?.reset();
  if (authRefs.error) authRefs.error.textContent = '';
  applyAuthMode();
  requestAnimationFrame(() => authRefs.form?.querySelector('input[name="username"]')?.focus());
}

function showShell() {
  document.getElementById('auth').hidden = true;
  const shell = document.getElementById('shell');
  shell.hidden = false;
}

function bindAuthForm() {
  authRefs.form = document.getElementById('auth-form');
  authRefs.error = document.getElementById('auth-error');
  authRefs.submitBtn = document.getElementById('auth-submit');
  authRefs.switchBtn = document.getElementById('auth-switch');
  const { form, error, submitBtn, switchBtn } = authRefs;

  switchBtn.addEventListener('click', () => {
    authMode = authMode === 'login' ? 'register' : 'login';
    error.textContent = '';
    applyAuthMode();
    form.querySelector('input[name="username"]')?.focus();
  });
  form.addEventListener('input', () => { if (error.textContent) error.textContent = ''; });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (submitBtn.disabled) return;
    submitBtn.disabled = true;
    const label = submitBtn.textContent;
    submitBtn.innerHTML = '<span class="spinner"></span>';
    error.textContent = '';
    try {
      const data = new FormData(form);
      const res = await api.post(`/api/auth/${authMode}`, {
        username: String(data.get('username') || '').trim(),
        password: String(data.get('password') || ''),
      });
      state.user = res.user;
      state.storage = res.storage;
      form.reset();
      showShell();
      renderRoute();
      toast(`Welcome, ${res.user.username}`, { type: 'success' });
    } catch (err) {
      error.textContent = err.message || 'Something went wrong';
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = label;
    }
  });
}

/* ------------------------------------------------------------------ *
 * Shell bindings
 * ------------------------------------------------------------------ */
function renderNavStorage() {
  const box = document.getElementById('nav-storage');
  if (!box) return;
  const s = state.storage;
  if (!s) { box.innerHTML = ''; return; }
  if (s.quota > 0) {
    const pct = Math.min(1, s.used / s.quota);
    box.innerHTML = `<div>${fmtBytes(s.used)} <span class="dim">/ ${fmtBytes(s.quota)}</span></div>
      <div class="meter${pct > .85 ? ' hot' : ''}"><i style="width:${(pct * 100).toFixed(1)}%"></i></div>`;
  } else {
    box.innerHTML = `<div>${fmtBytes(s.used)} <span class="dim">stored</span></div>`;
  }
}
function fmtBytes(n) {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n < 10 && i > 0 ? n.toFixed(1) : Math.round(n)} ${u[i]}`;
}

function bindShell() {
  const search = document.getElementById('search');
  let debounce = 0;

  function jumpToLibrary() {
    const q = search.value.trim();
    const params = new URLSearchParams();
    if (currentRoute.name === 'library') {
      if (currentRoute.query.kind) params.set('kind', currentRoute.query.kind);
      if (currentRoute.query.filter) params.set('filter', currentRoute.query.filter);
    }
    if (q) params.set('q', q);
    const qs = params.toString();
    navigate(qs ? `/library?${qs}` : '/library', { replace: currentRoute.name === 'library' });
  }

  search.addEventListener('input', () => { clearTimeout(debounce); debounce = setTimeout(jumpToLibrary, 240); });
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); clearTimeout(debounce); jumpToLibrary(); }
    else if (e.key === 'Escape') {
      clearTimeout(debounce);
      if (search.value) { search.value = ''; jumpToLibrary(); } else search.blur();
    }
  });

  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (!state.user) return;
      search.focus(); search.select();
    }
  });

  document.getElementById('upload-open').addEventListener('click', () => dashboard?.openUpload());
  document.getElementById('account-open').addEventListener('click', () => dashboard?.openAccount());
  document.getElementById('theme-toggle').addEventListener('click', () => {
    applyTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light');
  });

  document.addEventListener('click', (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = e.target.closest('a[data-link]');
    if (!a) return;
    const href = a.getAttribute('href');
    if (!href || href.startsWith('http') || href.startsWith('//') || href.startsWith('#')) return;
    if (a.target === '_blank') return;
    e.preventDefault();
    navigate(href);
  });

  window.addEventListener('popstate', () => { readerPushed = false; renderRoute({ restoreScroll: true }); });
}

/* ------------------------------------------------------------------ *
 * Reader bridge
 * ------------------------------------------------------------------ */
let dashboard = null;
let reader = null;
let readerOpen = false;
let suppressCloseNav = false;

async function closeReaderForRoute() {
  if (!readerOpen) return;
  readerOpen = false;
  suppressCloseNav = true;
  try { await reader.close(); } catch (e) { console.error('[reader-close]', e); }
  finally { suppressCloseNav = false; }
}

function onBookClosed() {
  readerOpen = false;
  const id = state.book && state.book.id;
  state.book = null;
  if (suppressCloseNav) return;
  if (readerPushed) { readerPushed = false; history.back(); }
  else navigate(id ? `/book/${id}` : '/', { replace: true });
}

function openBook(book) { if (book) navigate(`/read/${book.id}`); }

async function openReaderRoute(route, token) {
  const id = route.params.id;
  document.getElementById('auth').hidden = true;
  document.getElementById('shell').hidden = true;

  const root = document.getElementById('reader');
  const stage = document.getElementById('reader-stage');
  const title = document.getElementById('reader-title');
  root.hidden = false;
  title.textContent = 'Opening…';
  stage.innerHTML = '<div class="reader-loading"><span class="spinner"></span></div>';

  let data;
  try { data = await api.get(`/api/books/${id}`); }
  catch (e) {
    if (token !== renderToken || e.status === 401) return;
    stage.innerHTML = `<div class="reader-loading"><div style="text-align:center;display:grid;gap:14px;padding:24px">
      <p class="error" style="margin:0">${esc(e.message)}</p>
      <a class="btn primary" href="/library" data-link>Back to library</a></div></div>`;
    return;
  }
  if (token !== renderToken) return;

  if (data.book.status !== 'ready') {
    toast(data.book.status === 'processing' ? 'This book is still being processed' : (data.book.error || 'This book could not be processed'), { type: 'error' });
    navigate(`/book/${id}`, { replace: true });
    return;
  }

  await closeReaderForRoute();
  if (token !== renderToken) return;

  state.book = data.book;
  readerOpen = true;
  setPageTitle(data.book.title);
  await reader.open(data.book, data.progress);
}

/* ------------------------------------------------------------------ *
 * Render
 * ------------------------------------------------------------------ */
async function renderRoute({ restoreScroll = false } = {}) {
  const token = ++renderToken;
  const route = parseRoute();
  currentRoute = route;

  updateNav(route);
  syncSearch(route);
  setTitle(route);
  renderNavStorage();
  startProgress();

  try {
    if (!state.user) { showAuth(); return; }

    if (route.name === 'read') { await openReaderRoute(route, token); return; }

    await closeReaderForRoute();
    if (token !== renderToken) return;
    showShell();

    const view = document.getElementById('view');
    await dashboard.render(route, () => token !== renderToken);
    if (token !== renderToken) return;

    if (view) {
      view.classList.remove('view-enter');
      void view.offsetWidth;
      view.classList.add('view-enter');
    }
    const y = restoreScroll ? Number(history.state && history.state.scroll) || 0 : 0;
    requestAnimationFrame(() => { if (token === renderToken) window.scrollTo({ top: y, behavior: 'auto' }); });
  } catch (e) {
    if (e.status !== 401 && token === renderToken) {
      console.error('[render]', e);
      toast(e.message || 'Failed to load view', { type: 'error' });
    }
  } finally {
    if (token === renderToken) finishProgress();
  }
}

/* ------------------------------------------------------------------ *
 * Shared context
 * ------------------------------------------------------------------ */
const ctx = {
  api, state, toast, navigate, refresh, openBook, onBookClosed, showAuth,
  setPageTitle, confirm: confirmDialog, prompt: promptDialog, renderNavStorage,
  async logout() {
    try { await api.post('/api/auth/logout'); } catch { /* ignore */ }
    await closeReaderForRoute();
    state.user = null; state.storage = null; state.book = null;
    showAuth();
  },
};

/* ------------------------------------------------------------------ *
 * Boot splash
 * ------------------------------------------------------------------ */
function showBootSplash() {
  const el = document.createElement('div');
  el.style.cssText = 'position:fixed;inset:0;display:grid;place-items:center;background:var(--bg);z-index:200;transition:opacity .25s ease';
  el.innerHTML = '<div style="display:flex;flex-direction:column;align-items:center;gap:16px">'
    + '<div style="font:600 20px/1 var(--font-display);letter-spacing:-.02em;color:var(--text)">Novel Read</div>'
    + '<div class="spinner" style="width:18px;height:18px;color:var(--violet)"></div></div>';
  document.body.appendChild(el);
  return () => { el.style.opacity = '0'; setTimeout(() => el.remove(), 260); };
}

/* ------------------------------------------------------------------ *
 * Boot
 * ------------------------------------------------------------------ */
async function boot() {
  let saved = 'dark';
  try { saved = localStorage.getItem('nrw-theme') || 'dark'; } catch { /* ignore */ }
  applyTheme(saved === 'light' ? 'light' : 'dark');

  if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
  if (!history.state || typeof history.state !== 'object') history.replaceState({ nrw: 0, scroll: 0 }, '', location.href);

  const hideSplash = showBootSplash();
  bindAuthForm();
  bindShell();

  try {
    dashboard = initDashboard(ctx);
    reader = initReader(ctx);

    try { state.config = await api.get('/api/config'); }
    catch { state.config = { registration: 'open', maxUploadBytes: 0, opds: false, gemini: false }; }

    let me = null;
    try { me = await api.get('/api/auth/me'); } catch { /* unauthenticated */ }

    if (me && me.user) {
      state.user = me.user;
      state.storage = me.storage;
      showShell();
      renderRoute();
    } else {
      showAuth();
    }
  } catch (e) {
    console.error('[boot]', e);
    toast('Failed to start. Please reload the page.', { type: 'error' });
    showAuth();
  } finally {
    hideSplash();
  }
}

boot();