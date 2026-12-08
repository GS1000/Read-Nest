'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const rateLimit = require('express-rate-limit');
const { nameKey, cleanFolder, cleanFileName } = require('./series');
const gemini = require('./gemini');

module.exports = function buildRoutes(ctx) {
  const { config, db, library, formats, requireAuth, setSessionCookie, clearSessionCookie } = ctx;

  gemini.init(config);

  const router = express.Router();
  const authRouter = express.Router();
  const api = express.Router();

  /* ---------------------------------------------------------------- *
   * Helpers
   * ---------------------------------------------------------------- */
  const fail = (status, message) => {
    const e = new Error(message);
    e.status = status;
    return e;
  };
  const body = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});
  const intParam = (v, name = 'id') => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0) throw fail(400, `Bad ${name}`);
    return n;
  };
  const str = (v, max = 2000) => String(v ?? '').trim().slice(0, max);

  function requireAdmin(req, res, next) {
    if (!req.user) return res.status(401).json({ error: 'Not logged in' });
    if (!req.user.isAdmin) return res.status(403).json({ error: 'Admin only' });
    next();
  }

  /** Book the current user may see (raw DB row) or 404. Admin also sees pending public books. */
  function loadBook(req) {
    const row = db.getBookRow(intParam(req.params.id), req.user.id, !!req.user.isAdmin);
    if (!row) throw fail(404, 'Book not found');
    return row;
  }

  const ownsUpload = (row, uid) => row.source === 'upload' && row.owner_id === uid;

  /** Metadata editing, grouping and identify are admin-only. */
  const canEdit = (req) => !!req.user.isAdmin;
  const canGroup = (req) => !!req.user.isAdmin;
  /** Deleting and visibility: your own uploads, or the admin. */
  const canManage = (row, req) => row.source === 'upload' && (row.owner_id === req.user.id || !!req.user.isAdmin);

  function loadReadyBook(req) {
    const row = loadBook(req);
    if (row.status === 'processing') throw fail(409, 'This book is still being processed');
    if (row.status === 'error') throw fail(422, row.error || 'This book could not be processed');
    return row;
  }

  const MIME = {
    epub: 'application/epub+zip',
    pdf: 'application/pdf',
    mobi: 'application/x-mobipocket-ebook',
    azw: 'application/x-mobipocket-ebook',
    azw3: 'application/x-mobi8-ebook',
    fb2: 'application/x-fictionbook+xml',
    txt: 'text/plain; charset=utf-8',
    cbz: 'application/vnd.comicbook+zip',
    cbr: 'application/vnd.comicbook-rar',
    cb7: 'application/x-cb7',
    cbt: 'application/x-cbt',
  };
  const mimeFor = (format) => MIME[format] || 'application/octet-stream';

  function setAttachment(res, name) {
    const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
    const utf8 = encodeURIComponent(name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
    res.setHeader('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`);
  }

  /** sendFile with range support, always sandboxed so uploaded content can never run in our origin. */
  function sendSafe(res, file, mime) {
    res.setHeader('Content-Type', mime);
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
    res.setHeader('Cache-Control', 'private, max-age=0, must-revalidate');
    return new Promise((resolve, reject) => {
      res.sendFile(file, { dotfiles: 'allow', acceptRanges: true, cacheControl: false }, (err) => {
        if (!err || err.code === 'ECONNABORTED' || res.headersSent) return resolve();
        if (err.code === 'ENOENT') return reject(fail(404, 'File is missing on the server'));
        reject(err);
      });
    });
  }

  // Downloads always keep the ORIGINAL filename, even after a rename.
  async function sendBookFile(req, res, row, { download = false, original = false } = {}) {
    const file = original || download ? library.originalFile(row) : library.readableFile(row);
    if (download) setAttachment(res, row.original_name || `${row.title}.${row.format}`);
    await sendSafe(res, file, mimeFor(row.format));
  }

  async function sendCover(res, row) {
    const file = library.coverFile(row);
    if (!file) throw fail(404, 'No cover');
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
    res.setHeader('Cache-Control', 'private, max-age=86400');
    await new Promise((resolve, reject) => {
      res.sendFile(file, { dotfiles: 'allow', cacheControl: false }, (err) => {
        if (!err || err.code === 'ECONNABORTED' || res.headersSent) return resolve();
        reject(err.code === 'ENOENT' ? fail(404, 'No cover') : err);
      });
    });
  }

  /** Browsers send multipart names as latin1 bytes; recover UTF-8 names when that happened. */
  function fixName(name) {
    const n = String(name || 'file');
    if (/[^\u0000-\u00ff]/.test(n)) return n;
    const d = Buffer.from(n, 'latin1').toString('utf8');
    return d.includes('\uFFFD') ? n : d;
  }

  const pickVisibility = (v) => (v === 'public' ? 'public' : 'private');

  const normTags = (v) => {
    const list = Array.isArray(v) ? v : String(v ?? '').split(',');
    const seen = new Set();
    const out = [];
    for (let t of list) {
      t = String(t).replace(/,/g, ' ').trim().slice(0, 40);
      if (t && !seen.has(t.toLowerCase())) {
        seen.add(t.toLowerCase());
        out.push(t);
      }
    }
    return out.slice(0, 30).join(',');
  };

  const TYPES = ['novel', 'light novel', 'web novel', 'manga', 'manhwa', 'manhua', 'comic', 'other'];
  const pickType = (v, kind) => {
    const t = String(v ?? '').trim().toLowerCase();
    if (TYPES.includes(t)) return t;
    return kind === 'comic' ? 'comic' : 'novel';
  };

  /* ================================================================ *
   * AUTH   /api/auth/*   (public)
   * ================================================================ */
  const storageInfo = (user) => ({ used: db.storageUsed(user.id), quota: config.userQuotaBytes });

  authRouter.get('/me', (req, res) => {
    res.json({ user: req.user, storage: req.user ? storageInfo(req.user) : null });
  });

  authRouter.post('/register', async (req, res) => {
    if (config.registration !== 'open') throw fail(403, 'Registration is closed');
    const { username, password } = body(req);
    if (typeof username !== 'string' || !username.trim()) throw fail(400, 'Username is required');
    if (typeof password !== 'string' || !password.length) throw fail(400, 'Password is required');
    if (username.trim().toLowerCase() === config.admin.username.toLowerCase()) {
      throw fail(409, 'That username is already taken');
    }
    const user = await db.createUser(username.trim(), password);
    if (req.sessionToken) db.deleteSession(req.sessionToken);
    setSessionCookie(res, db.createSession(user.id, config.sessionDays));
    res.status(201).json({ user, storage: storageInfo(user) });
  });

  authRouter.post('/login', async (req, res) => {
    const { username, password } = body(req);
    if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
      throw fail(400, 'Username and password are required');
    }
    const user = await db.verifyLogin(username.trim(), password);
    if (!user) throw fail(401, 'Wrong username or password');
    if (req.sessionToken) db.deleteSession(req.sessionToken);
    setSessionCookie(res, db.createSession(user.id, config.sessionDays));
    res.json({ user, storage: storageInfo(user) });
  });

  authRouter.post('/logout', (req, res) => {
    if (req.sessionToken) db.deleteSession(req.sessionToken);
    clearSessionCookie(res);
    res.json({ ok: true });
  });

  authRouter.post('/password', requireAuth, async (req, res) => {
    // .env would overwrite it on the next restart, so it is blocked on purpose.
    if (req.user.isAdmin) throw fail(403, 'The admin password is managed in .env');
    const { current, next } = body(req);
    if (typeof current !== 'string' || typeof next !== 'string' || !next.length) {
      throw fail(400, 'Current and new password are required');
    }
    if (!(await db.checkPassword(req.user.id, current))) throw fail(403, 'Current password is wrong');
    await db.setPassword(req.user.id, next);
    db.deleteUserSessions(req.user.id, req.sessionToken);
    res.json({ ok: true });
  });

  router.get('/api/config', (req, res) => {
    res.json({
      registration: config.registration,
      maxUploadBytes: config.maxUploadBytes,
      opds: config.enableOpds,
      gemini: gemini.isConfigured(),
    });
  });

  router.use('/api/auth', authRouter);

  /* ================================================================ *
   * Everything below needs a login
   * ================================================================ */
  router.use('/api', requireAuth, api);

  /* ---------------- Dashboard + listing ---------------- */
  api.get('/dashboard', (req, res) => {
    res.json({ rows: db.dashboard(req.user.id), storage: storageInfo(req.user) });
  });

  api.get('/books', (req, res) => {
    const x = req.query;
    res.json(
      db.listBooks(req.user.id, {
        q: str(x.q, 200),
        kind: x.kind,
        format: str(x.format, 10),
        tag: str(x.tag, 40),
        filter: x.filter,
        shelfId: x.shelf ? intParam(x.shelf, 'shelf') : undefined,
        sort: x.sort,
        limit: x.limit,
        offset: x.offset,
      })
    );
  });

  api.get('/books/status', (req, res) => {
    const ids = String(req.query.ids || '').split(',').map(Number);
    res.json({ items: db.getBooks(ids, req.user.id) });
  });

  /* ---------------- Upload ---------------- */
  const uploadTmp = path.join(config.paths.cache, 'uploads');
  fs.mkdirSync(uploadTmp, { recursive: true });

  const upload = multer({
    storage: multer.diskStorage({
      destination: uploadTmp,
      filename: (req, file, cb) => cb(null, crypto.randomBytes(16).toString('hex')),
    }),
    limits: { fileSize: config.maxUploadBytes, files: 50 },
  });

  api.post('/upload', upload.array('files', 50), async (req, res) => {
    const files = req.files || [];
    const uid = req.user.id;
    const visibility = pickVisibility(req.query.visibility ?? body(req).visibility);
    const results = [];
    try {
      if (!files.length) throw fail(400, 'No files received');
      if (config.userQuotaBytes > 0) {
        const incoming = files.reduce((n, f) => n + f.size, 0);
        if (db.storageUsed(uid) + incoming > config.userQuotaBytes) throw fail(413, 'Not enough storage space left');
      }

      let paths = [];
      try {
        const p = JSON.parse(body(req).paths || '[]');
        if (Array.isArray(p)) paths = p;
      } catch (_) {}

      for (const [i, f] of files.entries()) {
        const name = fixName(f.originalname);
        try {
          const out = await library.ingestUpload({
            userId: uid,
            tmpPath: f.path,
            originalName: name,
            visibility,
            relativePath: cleanFolder(paths[i]),
          });
          const book = db.getBook(out.id, uid, false, !!req.user.isAdmin);
          results.push({ name, ok: true, duplicate: !!out.duplicate, pending: book && book.approval === 'pending', book });
        } catch (e) {
          const expected = e.status && e.status < 500;
          if (!expected) console.error('[upload]', name, e);
          results.push({ name, ok: false, error: expected ? e.message : 'Could not import this file' });
        }
      }
      res.json({ results, storage: storageInfo(req.user) });
    } finally {
      await Promise.all(files.map((f) => fs.promises.rm(f.path, { force: true }).catch(() => {})));
    }
  });

  /* ---------------- Single book ---------------- */
  api.get('/books/:id', (req, res) => {
    const row = loadBook(req);
    const book = db.getBook(row.id, req.user.id, true, !!req.user.isAdmin);
    if (!book) throw fail(404, 'Book not found');
    if (!book.mine && !req.user.isAdmin) delete book.health;
    book.canEdit = canEdit(req);
    book.canGroup = canGroup(req);
    book.canDelete = canManage(row, req);
    book.canChangeVisibility = canManage(row, req);
    book.canReview = !!req.user.isAdmin && row.source === 'upload';
    res.json({ book, progress: db.getProgress(req.user.id, row.id) });
  });

  api.patch('/books/:id', (req, res) => {
    const row = loadBook(req);
    const uid = req.user.id;
    const isAdmin = !!req.user.isAdmin;
    const b = body(req);
    const keys = Object.keys(b);

    // Regular users may only flip visibility on their own uploads.
    if (!isAdmin) {
      if (!ownsUpload(row, uid)) throw fail(403, 'You cannot edit this book');
      if (keys.some((k) => k !== 'visibility')) throw fail(403, 'Only the admin can edit metadata');
    }

    const f = {};
    if ('title' in b) {
      f.title = str(b.title, 500);
      if (!f.title) throw fail(400, 'Title cannot be empty');
    }
    if ('author' in b) f.author = str(b.author, 500);
    if ('seriesIndex' in b) {
      const n = Number(b.seriesIndex);
      f.series_index = b.seriesIndex === null || b.seriesIndex === '' || !Number.isFinite(n) ? null : n;
    }
    if ('description' in b) f.description = str(b.description, 20000);
    if ('language' in b) f.language = str(b.language, 20);
    if ('tags' in b) f.tags = normTags(b.tags);

    // Lock only what actually changed, so a reprocess cannot undo it
    const locked = new Set(String(row.locked || '').split(',').filter(Boolean));
    for (const [k, v] of Object.entries(f)) {
      if (v === row[k]) delete f[k];
      else locked.add(k);
    }

    const series = 'series' in b ? str(b.series, 500) : row.series;
    if (series !== row.series) {
      if (!canGroup(req)) throw fail(403, 'Only the admin can regroup books');
      let s = null;
      if (series) {
        const key = nameKey(series);
        if (!key) throw fail(400, 'Bad series name');
        s = db.findNamedSeries(row.owner_id, key, row.kind) ||
            db.createSeries({ ownerId: row.owner_id, name: series, key, kind: row.kind });
      }
      Object.assign(f, { series, series_id: s ? s.id : null, series_source: 'manual' });
      locked.add('series');
    }

    if ('visibility' in b && pickVisibility(b.visibility) !== row.visibility) {
      if (!canManage(row, req)) throw fail(403, 'You cannot change the visibility of this book');
      f.visibility = pickVisibility(b.visibility);
      // db.updateBook enforces review as well; being explicit keeps the intent clear.
      if (f.visibility === 'public') {
        const owner = row.owner_id != null ? db.getUserById(row.owner_id) : null;
        f.approval = isAdmin || (owner && owner.isAdmin) ? 'approved' : 'pending';
        f.reject_reason = null;
        f.reviewed_at = null;
      } else {
        f.approval = 'approved';
        f.reject_reason = null;
      }
    }

    if (Object.keys(f).length) {
      db.updateBook(row.id, { ...f, locked: [...locked].join(','), edited_by: uid });
      db.pruneSeries();
    }

    const book = db.getBook(row.id, uid, true, isAdmin);
    if (book) {
      book.canEdit = canEdit(req);
      book.canGroup = canGroup(req);
      book.canDelete = canManage(row, req);
      book.canChangeVisibility = canManage(row, req);
      book.canReview = isAdmin && row.source === 'upload';
    }
    res.json({ book });
  });

  api.delete('/books/:id', async (req, res) => {
    const row = loadBook(req);
    if (!canManage(row, req)) throw fail(403, 'You can only delete your own uploads');
    const old = db.deleteBook(row.id);
    if (old) await library.removeFiles(old).catch((e) => console.error('[delete files]', e));
    db.pruneSeries();
    res.json({ ok: true, storage: storageInfo(req.user) });
  });

  api.post('/books/:id/reprocess', (req, res) => {
    const row = loadBook(req);
    if (!canManage(row, req)) throw fail(403, 'You can only reprocess your own uploads');
    library.reprocess(row);
    res.status(202).json({ ok: true });
  });

  api.post('/books/:id/flags', (req, res) => {
    const row = loadBook(req);
    const b = body(req);
    let any = false;
    for (const flag of ['favorite', 'want', 'finished']) {
      if (flag in b) {
        db.setFlag(req.user.id, row.id, flag, !!b[flag]);
        any = true;
      }
    }
    if (!any) throw fail(400, 'Nothing to change');
    res.json({ book: db.getBook(row.id, req.user.id, false, !!req.user.isAdmin) });
  });

  /* ---------------- Progress ---------------- */
  api.put('/books/:id/progress', (req, res) => {
    const row = loadBook(req);
    const b = body(req);
    let percent = Number(b.percent);
    if (!Number.isFinite(percent)) percent = 0;
    percent = Math.min(Math.max(percent, 0), 1);
    const locator = b.locator ?? null;
    if (JSON.stringify(locator).length > 8000) throw fail(400, 'Locator is too large');
    db.saveProgress(req.user.id, row.id, {
      locator,
      percent,
      finished: 'finished' in b ? !!b.finished : undefined,
    });
    res.json({ ok: true });
  });

  /* ---------------- Reading content ---------------- */
  api.get('/books/:id/cover', async (req, res) => {
    await sendCover(res, loadBook(req));
  });

  api.get('/books/:id/file', async (req, res) => {
    const row = loadReadyBook(req);
    await sendBookFile(req, res, row, { download: req.query.download === '1' });
  });

  api.get('/books/:id/manifest', async (req, res) => {
    const row = loadReadyBook(req);
    res.setHeader('Cache-Control', 'private, max-age=0, must-revalidate');
    res.json(await formats.getManifest(row, library.readableFile(row)));
  });

  api.get('/books/:id/chapters/:n', async (req, res) => {
    const row = loadReadyBook(req);
    const ch = await formats.getChapter(row, library.readableFile(row), intParam(req.params.n, 'chapter'));
    if (!ch) throw fail(404, 'Chapter not found');
    res.setHeader('Cache-Control', 'private, max-age=0, must-revalidate');
    res.json(ch);
  });

  api.get('/books/:id/pages/:n', async (req, res) => {
    const row = loadReadyBook(req);
    const page = await formats.getPage(row, library.readableFile(row), intParam(req.params.n, 'page'));
    if (!page) throw fail(404, 'Page not found');
    await sendResource(res, page);
  });

  api.get('/books/:id/res/*rest', async (req, res) => {
    const row = loadReadyBook(req);
    const rel = [].concat(req.params.rest).join('/');
    const r = await formats.getResource(row, library.readableFile(row), rel);
    if (!r) throw fail(404, 'Resource not found');
    await sendResource(res, r);
  });

  async function sendResource(res, r) {
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; font-src 'self' data:");
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('Content-Type', r.mime || 'application/octet-stream');
    if (r.buffer) {
      res.setHeader('Content-Length', r.buffer.length);
      return res.end(r.buffer);
    }
    await new Promise((resolve, reject) => {
      res.sendFile(r.file, { dotfiles: 'allow', cacheControl: false }, (err) => {
        if (!err || err.code === 'ECONNABORTED' || res.headersSent) return resolve();
        reject(err.code === 'ENOENT' ? fail(404, 'Not found') : err);
      });
    });
  }

  /* ---------------- Series ---------------- */
  api.get('/series', (req, res) => {
    res.json({ series: db.listSeries(req.user.id) });
  });

  function loadSeries(req) {
    const s = db.getSeries(intParam(req.params.id));
    if (!s) throw fail(404, 'Series not found');
    let books = db.seriesBooks(s.id, req.user.id);
    if (!books.length && req.user.isAdmin) {
      books = db.seriesBookRows(s.id).map((r) => db.getBook(r.id, req.user.id, false, true)).filter(Boolean);
    }
    if (!books.length) throw fail(404, 'Series not found');
    return { s, books };
  }

  api.get('/series/:id', (req, res) => {
    const { s, books } = loadSeries(req);
    res.json({
      series: {
        id: s.id,
        name: s.name,
        kind: s.kind,
        description: s.description,
        author: s.author,
        tags: s.tags,
        language: s.language || '',
        canEdit: canEdit(req),
      },
      books,
    });
  });

  api.patch('/series/:id', requireAdmin, (req, res) => {
    const { s } = loadSeries(req);
    const b = body(req);
    const f = { edited_by: req.user.id };

    if ('name' in b) {
      f.name = str(b.name, 500);
      f.name_key = nameKey(f.name);
      if (!f.name_key) throw fail(400, 'Series name is required');
    }
    if ('description' in b) f.description = str(b.description, 20000);
    if ('author' in b) f.author = str(b.author, 500);
    if ('language' in b) f.language = str(b.language, 20);
    if ('tags' in b) f.tags = normTags(b.tags);

    db.updateSeries(s.id, f);
    if (f.name && f.name !== s.name) {
      for (const row of db.seriesBookRows(s.id)) {
        db.updateBook(row.id, { series: f.name, series_source: 'manual' });
      }
    }
    res.json({ ok: true });
  });

  function groupableBooks(req) {
    const ids = body(req).bookIds;
    if (!Array.isArray(ids) || !ids.length || ids.length > 200) throw fail(400, 'Select some books');
    return ids.map((v) => {
      const row = db.getBookRow(intParam(v, 'bookId'), req.user.id, true);
      if (!row) throw fail(404, 'Book not found');
      return row;
    });
  }

  api.post('/series/group', requireAdmin, (req, res) => {
    const rows = groupableBooks(req);
    const { owner_id: ownerId, kind } = rows[0];
    if (rows.some((r) => r.owner_id !== ownerId || r.kind !== kind)) {
      throw fail(400, 'Books and comics, or different owners, cannot be mixed');
    }

    let s;
    if (body(req).seriesId) {
      s = db.getSeries(intParam(body(req).seriesId, 'seriesId'));
      if (!s || s.owner_id !== ownerId || s.kind !== kind) throw fail(400, 'That series does not match');
    } else {
      const name = str(body(req).name, 500);
      const key = nameKey(name);
      if (!key) throw fail(400, 'Series name is required');
      s = db.findNamedSeries(ownerId, key, kind) || db.createSeries({ ownerId, name, key, kind });
    }

    for (const r of rows) {
      db.updateBook(r.id, { series_id: s.id, series: s.name, series_source: 'manual', edited_by: req.user.id });
    }
    db.pruneSeries();
    res.json({ seriesId: s.id });
  });

  api.post('/series/ungroup', requireAdmin, (req, res) => {
    for (const r of groupableBooks(req)) {
      db.updateBook(r.id, { series_id: null, series: '', series_source: 'manual', edited_by: req.user.id });
    }
    db.pruneSeries();
    res.json({ ok: true });
  });

  /* ================================================================ *
   * Identify (admin only, rate limited, saves nothing)
   * ================================================================ */
  const identifyLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: Math.max(1, config.gemini.rateLimit || 10),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `u${req.user ? req.user.id : req.ip}`,
    validate: false,
    message: { error: 'Too many identify requests. Wait a minute.' },
  });

  api.post('/books/:id/identify', requireAdmin, identifyLimiter, async (req, res) => {
    const row = loadBook(req);
    const b = body(req);
    const name = str(b.name, 300) || cleanFileName(row.original_name || row.file_path) || row.title;
    const type = pickType(b.type, row.kind);

    const suggestion = await gemini.identifyBook({
      name,
      type,
      current: {
        title: row.title,
        author: row.author,
        series: row.series,
        seriesIndex: row.series_index,
        language: row.language,
        tags: row.tags,
        description: String(row.description || '').slice(0, 600),
      },
    });

    res.json({ name, type, suggestion }); // nothing written
  });

  /** Books of a series the admin is allowed to look at. */
  function identifyInput(s, req) {
    return db
      .seriesBookRows(s.id)
      .map((r) => db.getBookRow(r.id, req.user.id, true))
      .filter(Boolean)
      .map((r) => ({
        id: r.id,
        fileName: cleanFileName(r.original_name || r.file_path) || r.title,
        currentTitle: r.title,
        currentIndex: r.series_index,
      }));
  }

  api.post('/series/:id/identify', requireAdmin, identifyLimiter, async (req, res) => {
    const { s } = loadSeries(req);
    const b = body(req);
    const name = str(b.name, 300) || s.name;
    const type = pickType(b.type, s.kind);
    const input = identifyInput(s, req);
    if (!input.length) throw fail(400, 'This series has no books you can identify');

    const out = await gemini.identifySeries({ name, type, books: input });
    const byId = new Map(out.rows.map((r) => [r.id, r]));

    res.json({
      name,
      type,
      series: out.series,
      batches: Math.ceil(input.length / Math.max(5, config.gemini.batchSize || 60)),
      rows: input.map((r) => {
        const hit = byId.get(r.id);
        return {
          bookId: r.id,
          fileName: r.fileName,
          oldTitle: r.currentTitle,
          oldIndex: r.currentIndex,
          title: hit ? hit.title : '',
          index: hit ? hit.index : null,
          found: !!hit,
        };
      }),
    }); // nothing written
  });

  api.post('/series/:id/identify/apply', requireAdmin, identifyLimiter, (req, res) => {
    const { s } = loadSeries(req);
    const b = body(req);

    // Re-validate everything: the client is never trusted.
    const src = b.seriesFields && typeof b.seriesFields === 'object' ? b.seriesFields : {};
    const fields = {};
    if ('name' in src) {
      fields.name = str(src.name, 500);
      if (!fields.name) throw fail(400, 'Series name cannot be empty');
    }
    if ('author' in src) fields.author = str(src.author, 500);
    if ('description' in src) fields.description = str(src.description, 20000);
    if ('language' in src) fields.language = str(src.language, 20);
    if ('tags' in src) fields.tags = normTags(src.tags);

    const renameBooks = !!b.renameBooks;
    const members = new Set(db.seriesBookRows(s.id).map((r) => r.id));
    const rows = [];
    if (renameBooks && Array.isArray(b.rows)) {
      const seen = new Set();
      for (const r of b.rows.slice(0, 2000)) {
        const id = Number(r && r.bookId);
        if (!Number.isInteger(id) || !members.has(id) || seen.has(id)) continue;
        seen.add(id);
        const title = str(r.title, 500);
        let index = null;
        if (r.index !== null && r.index !== '' && r.index !== undefined) {
          const n = Number(r.index);
          if (Number.isFinite(n)) index = n;
        }
        if (!title && index === null) continue;
        rows.push({ bookId: id, title, index });
      }
    }

    if (!Object.keys(fields).length && !rows.length) throw fail(400, 'Nothing to apply');

    const out = db.applySeriesIdentify({
      seriesId: s.id,
      fields,
      rows,
      renameBooks,
      adminId: req.user.id,
    });
    db.pruneSeries();
    res.json({ ok: true, ...out });
  });

  /* ================================================================ *
   * Admin: review queue
   * ================================================================ */
  const admin = express.Router();
  admin.use(requireAdmin);

  admin.get('/queue', (req, res) => {
    res.json({ items: db.pendingQueue(), stats: db.stats() });
  });

  function reviewTarget(req) {
    const row = db.getBookRowAny(intParam(req.params.id));
    if (!row) throw fail(404, 'Book not found');
    if (row.source !== 'upload') throw fail(400, 'Public-folder books do not need review');
    return row;
  }

  admin.post('/books/:id/approve', (req, res) => {
    const row = reviewTarget(req);
    db.setApproval(row.id, 'approved', null, req.user.id);
    res.json({ ok: true, book: db.getBook(row.id, req.user.id, true, true) });
  });

  admin.post('/books/:id/reject', (req, res) => {
    const row = reviewTarget(req);
    const reason = str(body(req).reason, 1000);
    if (!reason) throw fail(400, 'A reason is required');
    db.setApproval(row.id, 'rejected', reason, req.user.id);
    res.json({ ok: true, book: db.getBook(row.id, req.user.id, true, true) });
  });

  api.use('/admin', admin);

  /* ---------------- Reader settings ---------------- */
  api.get('/settings', (req, res) => {
    res.json({ settings: db.getSettings(req.user.id) });
  });

  api.put('/settings', (req, res) => {
    const incoming = body(req);
    const merged = { ...db.getSettings(req.user.id) };
    for (const [k, v] of Object.entries(incoming)) {
      if (v === null) delete merged[k];
      else merged[k] = v;
    }
    if (JSON.stringify(merged).length > 20000) throw fail(400, 'Settings are too large');
    db.saveSettings(req.user.id, merged);
    res.json({ settings: merged });
  });

  /* ---------------- Shelves ---------------- */
  api.get('/shelves', (req, res) => {
    res.json({ shelves: db.listShelves(req.user.id) });
  });

  api.post('/shelves', (req, res) => {
    const name = str(body(req).name, 100);
    if (!name) throw fail(400, 'Shelf name is required');
    res.status(201).json({ shelf: db.createShelf(req.user.id, name) });
  });

  api.patch('/shelves/:id', (req, res) => {
    const name = str(body(req).name, 100);
    if (!name) throw fail(400, 'Shelf name is required');
    if (!db.renameShelf(req.user.id, intParam(req.params.id), name)) throw fail(404, 'Shelf not found');
    res.json({ ok: true });
  });

  api.delete('/shelves/:id', (req, res) => {
    if (!db.deleteShelf(req.user.id, intParam(req.params.id))) throw fail(404, 'Shelf not found');
    res.json({ ok: true });
  });

  api.post('/shelves/:id/books', (req, res) => {
    const bookId = intParam(body(req).bookId, 'bookId');
    if (!db.getBookRow(bookId, req.user.id, !!req.user.isAdmin)) throw fail(404, 'Book not found');
    if (!db.addToShelf(req.user.id, intParam(req.params.id), bookId)) throw fail(404, 'Shelf not found');
    res.json({ ok: true });
  });

  api.delete('/shelves/:id/books/:bookId', (req, res) => {
    if (!db.removeFromShelf(req.user.id, intParam(req.params.id), intParam(req.params.bookId, 'bookId'))) {
      throw fail(404, 'Shelf not found');
    }
    res.json({ ok: true });
  });

  /* ================================================================ *
   * OPDS  /opds/*
   * ================================================================ */
  if (config.enableOpds) {
    const opds = express.Router();
    const basicCache = new Map();
    const failures = new Map();

    async function basicUser(req) {
      const h = req.headers.authorization || '';
      if (!/^Basic /i.test(h)) return null;
      const key = crypto.createHash('sha256').update(h).digest('hex');
      const hit = basicCache.get(key);
      if (hit && hit.exp > Date.now()) return hit.user;

      const ip = req.ip || 'unknown';
      const f = failures.get(ip);
      if (f && f.reset > Date.now() && f.n >= 20) throw fail(429, 'Too many failed logins');

      const decoded = Buffer.from(h.slice(6).trim(), 'base64').toString('utf8');
      const i = decoded.indexOf(':');
      if (i < 0) return null;
      const user = await db.verifyLogin(decoded.slice(0, i), decoded.slice(i + 1));
      if (!user) {
        const cur = f && f.reset > Date.now() ? f : { n: 0, reset: Date.now() + 15 * 60 * 1000 };
        cur.n++;
        failures.set(ip, cur);
        if (failures.size > 5000) failures.clear();
        return null;
      }
      basicCache.set(key, { user, exp: Date.now() + 60 * 1000 });
      if (basicCache.size > 500) basicCache.clear();
      return user;
    }

    opds.use(async (req, res, next) => {
      const user = req.user || (await basicUser(req));
      if (!user) {
        res.setHeader('WWW-Authenticate', 'Basic realm="Novel_Read_Web", charset="UTF-8"');
        return res.status(401).type('text/plain').send('Login required');
      }
      req.opdsUser = user;
      next();
    });

    const xml = (s) =>
      String(s ?? '')
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
        .replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));

    const CT_NAV = 'application/atom+xml;profile=opds-catalog;kind=navigation';
    const CT_ACQ = 'application/atom+xml;profile=opds-catalog;kind=acquisition';

    function feed({ title, id, self, kind, entries, links = [] }) {
      return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/terms/" xmlns:opds="http://opds-spec.org/2010/catalog">
<id>${xml(id)}</id>
<title>${xml(title)}</title>
<updated>${new Date().toISOString()}</updated>
<author><name>Novel_Read_Web</name></author>
<link rel="self" href="${xml(self)}" type="${kind === 'navigation' ? CT_NAV : CT_ACQ}"/>
<link rel="start" href="/opds" type="${CT_NAV}"/>
<link rel="search" href="/opds/search?q={searchTerms}" type="${CT_ACQ}"/>
${links.map((l) => `  <link rel="${xml(l.rel)}" href="${xml(l.href)}" type="${CT_ACQ}"/>`).join('\n')}
${entries.join('\n')}
</feed>`;
    }

    const navEntry = (title, href, note) => `  <entry>
<title>${xml(title)}</title>
<id>urn:novelreadweb:nav:${xml(href)}</id>
<updated>${new Date().toISOString()}</updated>
<content type="text">${xml(note)}</content>
<link rel="subsection" href="${xml(href)}" type="${CT_ACQ}"/>
</entry>`;

    const bookEntry = (b) => `  <entry>
<title>${xml(b.title)}</title>
<id>urn:novelreadweb:book:${b.id}</id>
<updated>${new Date(b.addedAt || Date.now()).toISOString()}</updated>
${b.author ? `    <author><name>${xml(b.author)}</name></author>\n` : ''}${b.language ? `    <dc:language>${xml(b.language)}</dc:language>\n` : ''}${b.description ? `    <summary type="text">${xml(b.description.slice(0, 2000))}</summary>\n` : ''}${b.tags.map((t) => `    <category term="${xml(t)}" label="${xml(t)}"/>`).join('\n')}
<link rel="http://opds-spec.org/acquisition" href="/opds/books/${b.id}/file" type="${xml(mimeFor(b.format).split(';')[0])}"/>
${b.coverUrl ? `    <link rel="http://opds-spec.org/image" href="/opds/books/${b.id}/cover" type="image/jpeg"/>
<link rel="http://opds-spec.org/image/thumbnail" href="/opds/books/${b.id}/cover" type="image/jpeg"/>
` : ''}  </entry>`;

    const send = (res, kind, text) => {
      res.setHeader('Content-Type', `${kind === 'navigation' ? CT_NAV : CT_ACQ}; charset=utf-8`);
      res.send(text);
    };

    opds.get('/', (req, res) => {
      send(res, 'navigation', feed({
        title: 'Novel_Read_Web',
        id: 'urn:novelreadweb:root',
        self: '/opds',
        kind: 'navigation',
        entries: [
          navEntry('Recently added', '/opds/list/recent', 'Newest books first'),
          navEntry('Continue reading', '/opds/list/reading', 'Books you started'),
          navEntry('Favorites', '/opds/list/favorites', 'Your favorites'),
          navEntry('All books (A-Z)', '/opds/list/all', 'Everything, sorted by title'),
          navEntry('Comics', '/opds/list/comics', 'CBZ / CBR and other comics'),
          navEntry('Public library', '/opds/list/public', 'Books shared with everyone'),
        ],
      }));
    });

    const LISTS = {
      recent: { title: 'Recently added', opts: { sort: 'recent' } },
      reading: { title: 'Continue reading', opts: { filter: 'reading', sort: 'lastread' } },
      favorites: { title: 'Favorites', opts: { filter: 'favorites', sort: 'title' } },
      all: { title: 'All books', opts: { sort: 'title' } },
      comics: { title: 'Comics', opts: { kind: 'comic', sort: 'title' } },
      public: { title: 'Public library', opts: { filter: 'public', sort: 'title' } },
    };
    const PAGE = 50;

    function sendList(req, res, { title, id, base, opts }) {
      const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
      const { items, total } = db.listBooks(req.opdsUser.id, { ...opts, limit: PAGE, offset: (page - 1) * PAGE });
      const sep = base.includes('?') ? '&' : '?';
      const links = [];
      if (page > 1) links.push({ rel: 'previous', href: `${base}${sep}page=${page - 1}` });
      if (page * PAGE < total) links.push({ rel: 'next', href: `${base}${sep}page=${page + 1}` });
      send(res, 'acquisition', feed({
        title, id,
        self: page > 1 ? `${base}${sep}page=${page}` : base,
        kind: 'acquisition',
        entries: items.map(bookEntry),
        links,
      }));
    }

    opds.get('/list/:name', (req, res) => {
      const def = LISTS[req.params.name];
      if (!def) throw fail(404, 'Unknown list');
      sendList(req, res, {
        title: def.title,
        id: `urn:novelreadweb:list:${req.params.name}`,
        base: `/opds/list/${req.params.name}`,
        opts: def.opts,
      });
    });

    opds.get('/search', (req, res) => {
      const text = str(req.query.q, 200);
      sendList(req, res, {
        title: `Search: ${text}`,
        id: `urn:novelreadweb:search:${text}`,
        base: `/opds/search?q=${encodeURIComponent(text)}`,
        opts: { q: text },
      });
    });

    // OPDS keeps the strict rule: pending / rejected books never appear here.
    function opdsBook(req) {
      const row = db.getBookRow(intParam(req.params.id), req.opdsUser.id);
      if (!row) throw fail(404, 'Book not found');
      if (row.status !== 'ready') throw fail(409, 'Book is not ready');
      return row;
    }

    opds.get('/books/:id/file', async (req, res) => {
      const row = opdsBook(req);
      setAttachment(res, row.original_name || `${row.title}.${row.format}`);
      await sendSafe(res, library.originalFile(row), mimeFor(row.format));
    });

    opds.get('/books/:id/cover', async (req, res) => {
      await sendCover(res, opdsBook(req));
    });

    router.use('/opds', opds);
  }

  return router;
};