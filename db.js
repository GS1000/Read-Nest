'use strict';

const crypto = require('crypto');
const { promisify } = require('util');
const Database = require('better-sqlite3');
const { nameKey } = require('./series');

const scrypt = promisify(crypto.scrypt);
const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const DAY = 24 * 60 * 60 * 1000;

let db = null;
const stmts = new Map();

/** Cached prepared statement (only for fixed SQL strings). */
function q(sql) {
  let s = stmts.get(sql);
  if (!s) {
    s = db.prepare(sql);
    stmts.set(sql, s);
  }
  return s;
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

const isConstraint = (e) => e && typeof e.code === 'string' && e.code.startsWith('SQLITE_CONSTRAINT');
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const likeEscape = (s) => String(s).replace(/[\\%_]/g, '\\$&');

const COMIC_FORMATS = new Set(['cbz', 'cbr', 'cb7', 'cbt']);
const kindOf = (format) => (COMIC_FORMATS.has(String(format).toLowerCase()) ? 'comic' : 'book');

const APPROVALS = ['pending', 'approved', 'rejected'];

/* ------------------------------------------------------------------ *
 * Schema + migrations (PRAGMA user_version tracks progress)
 * Add new migrations to the END of this array, never edit old ones.
 * ------------------------------------------------------------------ */
const MIGRATIONS = [
  `
CREATE TABLE users (
  id          INTEGER PRIMARY KEY,
  username    TEXT NOT NULL UNIQUE COLLATE NOCASE,
  pass_hash   TEXT NOT NULL,
  is_admin    INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL
);

CREATE TABLE sessions (
  token_hash  TEXT PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);
CREATE INDEX idx_sessions_user ON sessions(user_id);
CREATE INDEX idx_sessions_exp  ON sessions(expires_at);

CREATE TABLE series (
  id          INTEGER PRIMARY KEY,
  owner_id    INTEGER REFERENCES users(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  name_key    TEXT NOT NULL,
  kind        TEXT NOT NULL,
  folder      TEXT,
  description TEXT NOT NULL DEFAULT '',
  author      TEXT NOT NULL DEFAULT '',
  tags        TEXT NOT NULL DEFAULT '',
  language    TEXT NOT NULL DEFAULT '',
  edited_by   INTEGER REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX idx_series_lookup ON series(owner_id, name_key);

CREATE TABLE books (
  id             INTEGER PRIMARY KEY,
  owner_id       INTEGER REFERENCES users(id) ON DELETE CASCADE,  -- NULL = public folder
  source         TEXT NOT NULL DEFAULT 'upload',                  -- upload | public
  visibility     TEXT NOT NULL DEFAULT 'private',                 -- private | public
  status         TEXT NOT NULL DEFAULT 'processing',              -- processing | ready | error
  error          TEXT,
  approval       TEXT NOT NULL DEFAULT 'approved',                -- pending | approved | rejected
  reject_reason  TEXT,
  reviewed_at    INTEGER,
  title          TEXT NOT NULL,
  author         TEXT NOT NULL DEFAULT '',
  series         TEXT NOT NULL DEFAULT '',
  series_index   REAL,
  description    TEXT NOT NULL DEFAULT '',
  language       TEXT NOT NULL DEFAULT '',
  tags           TEXT NOT NULL DEFAULT '',                        -- comma separated
  format         TEXT NOT NULL,
  kind           TEXT NOT NULL DEFAULT 'book',                    -- book | comic
  file_path      TEXT NOT NULL,   -- upload: relative to data/books, public: absolute path
  repaired_path  TEXT,            -- relative to data/cache (set by library.js)
  cover_path     TEXT,            -- relative to data/covers
  file_size      INTEGER NOT NULL DEFAULT 0,
  hash           TEXT,
  original_name  TEXT,
  page_count     INTEGER,
  page_sizes     TEXT,            -- JSON [[w,h], ...] for comics
  health         TEXT,            -- JSON repair report
  series_id      INTEGER REFERENCES series(id) ON DELETE SET NULL,
  series_source  TEXT,
  folder         TEXT,
  content_hash   TEXT,
  locked         TEXT NOT NULL DEFAULT '',
  edited_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  added_at       INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
CREATE INDEX idx_books_owner    ON books(owner_id);
CREATE INDEX idx_books_hash     ON books(hash);
CREATE INDEX idx_books_added    ON books(added_at);
CREATE INDEX idx_books_approval ON books(approval, visibility);
CREATE UNIQUE INDEX idx_books_public_path ON books(file_path) WHERE source = 'public';

-- everything a user has with a book: flags + reading position
CREATE TABLE user_books (
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  book_id       INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  favorite      INTEGER NOT NULL DEFAULT 0,
  want          INTEGER NOT NULL DEFAULT 0,
  finished      INTEGER NOT NULL DEFAULT 0,
  locator       TEXT,             -- JSON (EPUB CFI / PDF page / comic page / text offset)
  percent       REAL NOT NULL DEFAULT 0,
  last_read_at  INTEGER,
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (user_id, book_id)
);
CREATE INDEX idx_ub_lastread ON user_books(user_id, last_read_at);

CREATE TABLE settings (
  user_id     INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  data        TEXT NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE TABLE shelves (
  id          INTEGER PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name        TEXT NOT NULL COLLATE NOCASE,
  created_at  INTEGER NOT NULL,
  UNIQUE (user_id, name)
);

CREATE TABLE shelf_books (
  shelf_id    INTEGER NOT NULL REFERENCES shelves(id) ON DELETE CASCADE,
  book_id     INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  added_at    INTEGER NOT NULL,
  PRIMARY KEY (shelf_id, book_id)
);

-- rowid of this table = books.id
CREATE VIRTUAL TABLE books_fts USING fts5(
  title, author, series, tags, description, body,
  tokenize = 'unicode61 remove_diacritics 2'
);
`,
];

function migrate() {
  let v = db.pragma('user_version', { simple: true });
  for (; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      const m = MIGRATIONS[v];
      if (typeof m === 'function') m(db);
      else db.exec(m);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
}

/* ------------------------------------------------------------------ *
 * Lifecycle
 * ------------------------------------------------------------------ */
function init(config) {
  if (db) return db;
  db = new Database(config.paths.db);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  migrate();

  // Anything left "processing" from a crash/restart can be retried from the UI
  q(`UPDATE books SET status='error', error='Processing was interrupted. Use "Retry".', updated_at=?
     WHERE status='processing'`).run(Date.now());

  return db;
}

function close() {
  if (!db) return;
  try {
    db.pragma('wal_checkpoint(TRUNCATE)');
  } catch (_) {}
  db.close();
  db = null;
  stmts.clear();
}

/* ------------------------------------------------------------------ *
 * Passwords (scrypt, any length, no native build needed)
 * ------------------------------------------------------------------ */
async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(String(password), salt, 64, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), key.toString('base64')].join('$');
}

async function verifyPassword(password, stored) {
  try {
    const [algo, N, r, p, saltB64, keyB64] = String(stored).split('$');
    if (algo !== 'scrypt') return false;
    const key = Buffer.from(keyB64, 'base64');
    const test = await scrypt(String(password), Buffer.from(saltB64, 'base64'), key.length, {
      N: +N,
      r: +r,
      p: +p,
      maxmem: SCRYPT.maxmem,
    });
    return test.length === key.length && crypto.timingSafeEqual(test, key);
  } catch (_) {
    return false;
  }
}

let dummyHash = null; // used so "unknown user" takes as long as "wrong password"

/* ------------------------------------------------------------------ *
 * Users
 * ------------------------------------------------------------------ */
const publicUser = (r) => (r ? { id: r.id, username: r.username, isAdmin: !!r.is_admin } : null);

/** Regular signups are never admin. The only admin comes from .env (ensureAdmin). */
async function createUser(username, password) {
  const hash = await hashPassword(password);
  try {
    const id = q('INSERT INTO users (username, pass_hash, is_admin, created_at) VALUES (?, ?, 0, ?)').run(
      username,
      hash,
      Date.now()
    ).lastInsertRowid;
    return getUserById(Number(id));
  } catch (e) {
    if (isConstraint(e)) throw httpError(409, 'That username is already taken');
    throw e;
  }
}

/**
 * The single admin account, defined by ADMIN_USERNAME / ADMIN_PASSWORD.
 *  - missing        -> created
 *  - password differs -> hash updated and every session dropped
 *  - everyone else  -> demoted, so the env username is the only admin
 */
async function ensureAdmin(username, password) {
  const name = String(username || '').trim();
  if (!name || !password) throw new Error('ADMIN_USERNAME and ADMIN_PASSWORD are required');

  let row = q('SELECT * FROM users WHERE username = ?').get(name);

  if (!row) {
    const hash = await hashPassword(password);
    try {
      q('INSERT INTO users (username, pass_hash, is_admin, created_at) VALUES (?, ?, 1, ?)').run(
        name,
        hash,
        Date.now()
      );
    } catch (e) {
      if (!isConstraint(e)) throw e;
    }
    row = q('SELECT * FROM users WHERE username = ?').get(name);
  } else if (!(await verifyPassword(password, row.pass_hash))) {
    const hash = await hashPassword(password);
    const uid = row.id;
    db.transaction(() => {
      q('UPDATE users SET pass_hash = ?, is_admin = 1 WHERE id = ?').run(hash, uid);
      q('DELETE FROM sessions WHERE user_id = ?').run(uid);
    })();
    console.log('[admin] password updated from .env — all admin sessions were signed out');
  } else if (!row.is_admin) {
    q('UPDATE users SET is_admin = 1 WHERE id = ?').run(row.id);
  }

  q('UPDATE users SET is_admin = 0 WHERE id != ?').run(row.id);
  return publicUser(q('SELECT * FROM users WHERE id = ?').get(row.id));
}

/** Returns the user, or null if username/password is wrong. */
async function verifyLogin(username, password) {
  const row = q('SELECT * FROM users WHERE username = ?').get(String(username));
  if (!row) {
    dummyHash = dummyHash || (await hashPassword('dummy-password'));
    await verifyPassword(password, dummyHash);
    return null;
  }
  return (await verifyPassword(password, row.pass_hash)) ? publicUser(row) : null;
}

function getUserById(id) {
  return publicUser(q('SELECT * FROM users WHERE id = ?').get(id));
}

function getUserByName(username) {
  return publicUser(q('SELECT * FROM users WHERE username = ?').get(String(username)));
}

function listUsers() {
  return q(
    `SELECT u.id, u.username, u.is_admin, u.created_at,
            (SELECT COUNT(*) FROM books b WHERE b.owner_id = u.id) AS books,
            (SELECT COALESCE(SUM(file_size),0) FROM books b WHERE b.owner_id = u.id) AS bytes
     FROM users u ORDER BY u.id`
  ).all();
}

async function setPassword(userId, password) {
  const hash = await hashPassword(password);
  return q('UPDATE users SET pass_hash = ? WHERE id = ?').run(hash, userId).changes > 0;
}

async function checkPassword(userId, password) {
  const row = q('SELECT pass_hash FROM users WHERE id = ?').get(userId);
  return row ? verifyPassword(password, row.pass_hash) : false;
}

/** Book rows owned by a user (used when deleting a user, files first). */
function booksOwnedBy(userId) {
  return q('SELECT * FROM books WHERE owner_id = ?').all(userId);
}

function deleteUser(userId) {
  return db.transaction(() => {
    for (const b of q('SELECT id FROM books WHERE owner_id = ?').all(userId)) {
      q('DELETE FROM books_fts WHERE rowid = ?').run(b.id);
    }
    return q('DELETE FROM users WHERE id = ?').run(userId).changes > 0;
  })();
}

function storageUsed(userId) {
  return q('SELECT COALESCE(SUM(file_size), 0) AS n FROM books WHERE owner_id = ?').get(userId).n;
}

/* ------------------------------------------------------------------ *
 * Sessions (token stored hashed)
 * ------------------------------------------------------------------ */
function createSession(userId, days) {
  const token = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  q('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run(
    sha256(token),
    userId,
    now,
    now + days * DAY
  );
  return token;
}

function getUserBySession(token) {
  if (!token || typeof token !== 'string') return null;
  const row = q(
    `SELECT u.id, u.username, u.is_admin
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`
  ).get(sha256(token), Date.now());
  return publicUser(row);
}

function deleteSession(token) {
  if (token) q('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
}

/** Log a user out everywhere, optionally keeping the current session. */
function deleteUserSessions(userId, exceptToken) {
  if (exceptToken) {
    q('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').run(userId, sha256(exceptToken));
  } else {
    q('DELETE FROM sessions WHERE user_id = ?').run(userId);
  }
}

function purgeExpiredSessions() {
  if (db) q('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());
}

/* ------------------------------------------------------------------ *
 * Books: shape + access
 * ------------------------------------------------------------------ */

// Shared library rule: approved, ready, public books + everything you own.
const VISIBLE = `((b.visibility = 'public' AND b.status = 'ready' AND b.approval = 'approved')
                  OR b.owner_id = @uid)`;

// Direct access only (getBook / getBookRow): the admin may also open a public
// book that is still pending or was rejected, so it can be previewed in the queue.
const VISIBLE_DIRECT = `((b.visibility = 'public'
                          AND (@admin = 1 OR (b.status = 'ready' AND b.approval = 'approved')))
                         OR b.owner_id = @uid)`;

const BOOK_COLS = `
  b.id, b.series_id, b.owner_id, b.source, b.visibility, b.status, b.error,
  b.approval, b.reject_reason,
  b.title, b.author, b.series, b.series_index, b.description, b.language, b.tags,
  b.format, b.kind, b.cover_path, b.file_size, b.page_count, b.original_name,
  b.added_at, b.updated_at,
  COALESCE(ub.favorite, 0) AS favorite, COALESCE(ub.want, 0) AS want,
  COALESCE(ub.finished, 0) AS finished, COALESCE(ub.percent, 0) AS percent,
  ub.last_read_at AS last_read_at`;

const FROM_BOOKS = `FROM books b LEFT JOIN user_books ub ON ub.book_id = b.id AND ub.user_id = @uid`;

function parseJSON(s, fallback = null) {
  if (s == null || s === '') return fallback;
  try {
    return JSON.parse(s);
  } catch (_) {
    return fallback;
  }
}

function mapBook(r, uid, isAdmin = false) {
  if (!r) return null;
  const mine = r.owner_id != null && r.owner_id === uid;
  const out = {
    id: r.id,
    seriesId: r.series_id,
    title: r.title,
    author: r.author || '',
    series: r.series || '',
    seriesIndex: r.series_index,
    description: r.description || '',
    language: r.language || '',
    tags: r.tags ? r.tags.split(',').filter(Boolean) : [],
    format: r.format,
    kind: r.kind,
    visibility: r.visibility,
    source: r.source,
    status: r.status,
    error: r.error || null,
    size: r.file_size,
    pageCount: r.page_count,
    originalName: r.original_name || null,
    addedAt: r.added_at,
    mine,
    coverUrl: r.cover_path ? `/api/books/${r.id}/cover?v=${r.updated_at}` : null,
    favorite: !!r.favorite,
    want: !!r.want,
    finished: !!r.finished,
    percent: r.percent || 0,
    lastReadAt: r.last_read_at || null,
  };
  // Review state is private to the owner and the admin
  if (mine || isAdmin) {
    out.approval = r.approval || 'approved';
    out.rejectReason = r.reject_reason || null;
  }
  if ('health' in r) out.health = parseJSON(r.health);
  return out;
}

/** Mapped book with this user's flags. detail=true adds the repair report + shelf ids. */
function getBook(id, uid, detail = false, isAdmin = false) {
  const r = q(
    `SELECT ${BOOK_COLS}${detail ? ', b.health' : ''} ${FROM_BOOKS}
     WHERE b.id = @id AND ${VISIBLE_DIRECT}`
  ).get({ id, uid, admin: isAdmin ? 1 : 0 });
  const book = mapBook(r, uid, isAdmin);
  if (book && detail) {
    book.shelves = q(
      `SELECT sb.shelf_id FROM shelf_books sb JOIN shelves s ON s.id = sb.shelf_id
       WHERE sb.book_id = @id AND s.user_id = @uid`
    )
      .all({ id, uid })
      .map((x) => x.shelf_id);
  }
  return book;
}

/** Several books at once (upload status polling). */
function getBooks(ids, uid) {
  const list = [...new Set((ids || []).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 100);
  if (!list.length) return [];
  const p = { uid };
  const slots = list.map((n, i) => {
    p[`i${i}`] = n;
    return `@i${i}`;
  });
  const rows = db
    .prepare(`SELECT ${BOOK_COLS} ${FROM_BOOKS} WHERE b.id IN (${slots.join(',')}) AND ${VISIBLE}`)
    .all(p);
  return rows.map((r) => mapBook(r, uid));
}

/** Raw DB row (with file paths) if this user may see it, else undefined. */
function getBookRow(id, uid, isAdmin = false) {
  return q(`SELECT b.* FROM books b WHERE b.id = @id AND ${VISIBLE_DIRECT}`).get({
    id,
    uid,
    admin: isAdmin ? 1 : 0,
  });
}

/** Raw row, no access check (library.js / background jobs). */
function getBookRowAny(id) {
  return q('SELECT * FROM books WHERE id = ?').get(id);
}

const BOOK_WRITABLE = [
  'title', 'author', 'series', 'series_index', 'description', 'language', 'tags',
  'visibility', 'status', 'error', 'approval', 'reject_reason', 'reviewed_at',
  'format', 'kind', 'file_path', 'repaired_path',
  'cover_path', 'file_size', 'hash', 'original_name', 'page_count', 'page_sizes', 'health',
  'series_id', 'series_source', 'folder', 'content_hash', 'locked', 'edited_by',
];

const BOOK_META = ['title', 'author', 'series', 'tags', 'description'];

function cleanFields(fields) {
  const out = {};
  for (const k of BOOK_WRITABLE) {
    if (!(k in fields)) continue;
    let v = fields[k];
    if ((k === 'health' || k === 'page_sizes') && v != null && typeof v !== 'string') v = JSON.stringify(v);
    if (k === 'approval') v = APPROVALS.includes(v) ? v : 'approved';
    if (v === undefined) v = null;
    out[k] = v;
  }
  if (out.format) {
    out.format = String(out.format).toLowerCase();
    if (!('kind' in out)) out.kind = kindOf(out.format);
  }
  return out;
}

/**
 * Review is enforced here so no route can forget it:
 *   owned upload private -> public  = pending (unless the owner is admin)
 *   public -> private               = approved again, rejection cleared
 * An explicit `approval` in the same call always wins (admin actions).
 */
function applyVisibilityReview(id, f) {
  if (!('visibility' in f) || 'approval' in f) return;
  const cur = q('SELECT owner_id, source, visibility FROM books WHERE id = ?').get(id);
  if (!cur || cur.source !== 'upload' || cur.owner_id == null) return;
  if (f.visibility === cur.visibility) return;

  if (f.visibility === 'public') {
    const owner = getUserById(cur.owner_id);
    if (!owner || !owner.isAdmin) {
      f.approval = 'pending';
      f.reject_reason = null;
      f.reviewed_at = null;
    }
  } else {
    f.approval = 'approved';
    f.reject_reason = null;
  }
}

function insertBook(fields) {
  const f = cleanFields(fields);
  if (!f.format || !f.file_path) throw new Error('insertBook needs format and file_path');
  if (!f.title || !String(f.title).trim()) f.title = 'Untitled';
  const now = Date.now();
  const row = {
    owner_id: fields.owner_id ?? null,
    source: fields.source || 'upload',
    visibility: 'private',
    status: 'processing',
    approval: 'approved',
    ...f,
    added_at: now,
    updated_at: now,
  };
  const cols = Object.keys(row);
  const id = Number(
    db
      .prepare(`INSERT INTO books (${cols.join(',')}) VALUES (${cols.map((c) => '@' + c).join(',')})`)
      .run(row).lastInsertRowid
  );
  ftsRefresh(id);
  return id;
}

function updateBook(id, fields) {
  const f = cleanFields(fields);
  applyVisibilityReview(id, f);
  const cols = Object.keys(f);
  if (!cols.length) return false;
  f.updated_at = Date.now();
  f.id = id;
  const res = db
    .prepare(`UPDATE books SET ${[...cols, 'updated_at'].map((c) => `${c} = @${c}`).join(', ')} WHERE id = @id`)
    .run(f);
  if (res.changes && cols.some((c) => BOOK_META.includes(c))) ftsRefresh(id);
  return res.changes > 0;
}

/** Deletes the DB rows and returns the old row so the caller can delete the files. */
function deleteBook(id) {
  return db.transaction(() => {
    const row = q('SELECT * FROM books WHERE id = ?').get(id);
    if (!row) return null;
    q('DELETE FROM books_fts WHERE rowid = ?').run(id);
    q('DELETE FROM books WHERE id = ?').run(id);
    return row;
  })();
}

/** Same file already stored for this owner (owner null = public folder). */
function findByHash(hash, ownerId) {
  return ownerId == null
    ? q('SELECT * FROM books WHERE hash = ? AND owner_id IS NULL').get(hash)
    : q('SELECT * FROM books WHERE hash = ? AND owner_id = ?').get(hash, ownerId);
}

/** For the public-folder scanner. */
function publicBookRows() {
  return q(`SELECT * FROM books WHERE source = 'public'`).all();
}

/* ------------------------------------------------------------------ *
 * Review queue (admin)
 * ------------------------------------------------------------------ */
function pendingQueue() {
  return q(
    `SELECT b.id, b.title, b.author, b.series, b.series_id, b.format, b.kind,
            b.status, b.error, b.cover_path, b.file_size, b.page_count,
            b.original_name, b.added_at, b.updated_at, b.owner_id,
            u.username AS uploader
     FROM books b LEFT JOIN users u ON u.id = b.owner_id
     WHERE b.visibility = 'public' AND b.approval = 'pending' AND b.source = 'upload'
     ORDER BY b.added_at ASC, b.id ASC`
  )
    .all()
    .map((r) => ({
      id: r.id,
      title: r.title,
      author: r.author || '',
      series: r.series || '',
      seriesId: r.series_id,
      format: r.format,
      kind: r.kind,
      status: r.status,
      error: r.error || null,
      size: r.file_size,
      pageCount: r.page_count,
      originalName: r.original_name || null,
      addedAt: r.added_at,
      updatedAt: r.updated_at,
      uploaderId: r.owner_id,
      uploader: r.uploader || '(deleted user)',
      coverUrl: r.cover_path ? `/api/books/${r.id}/cover?v=${r.updated_at}` : null,
    }));
}

function setApproval(id, state, reason, adminId) {
  if (!APPROVALS.includes(state)) throw httpError(400, 'Bad approval state');
  const now = Date.now();
  return (
    q(
      `UPDATE books SET approval = ?, reject_reason = ?, reviewed_at = ?, edited_by = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      state,
      state === 'rejected' ? String(reason || '').trim().slice(0, 1000) || null : null,
      now,
      adminId ?? null,
      now,
      id
    ).changes > 0
  );
}

/* ------------------------------------------------------------------ *
 * Full-text search index
 * ------------------------------------------------------------------ */
function ftsUpsert(bookId, doc) {
  db.transaction(() => {
    q('DELETE FROM books_fts WHERE rowid = ?').run(bookId);
    q(
      `INSERT INTO books_fts (rowid, title, author, series, tags, description, body)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      bookId,
      doc.title || '',
      doc.author || '',
      doc.series || '',
      (doc.tags || '').replace(/,/g, ' '),
      doc.description || '',
      doc.body || ''
    );
  })();
}

/** Re-index metadata from the books table, keeping any already indexed body text. */
function ftsRefresh(bookId) {
  const b = q('SELECT title, author, series, tags, description FROM books WHERE id = ?').get(bookId);
  if (!b) return;
  const old = q('SELECT body FROM books_fts WHERE rowid = ?').get(bookId);
  ftsUpsert(bookId, { ...b, body: old ? old.body : '' });
}

function ftsTokens(text) {
  return String(text)
    .split(/[^\p{L}\p{N}\p{M}]+/u)
    .filter(Boolean)
    .slice(0, 8);
}

/* ------------------------------------------------------------------ *
 * Listing + search
 * ------------------------------------------------------------------ */
const SORTS = {
  recent: 'b.added_at DESC, b.id DESC',
  oldest: 'b.added_at ASC, b.id ASC',
  title: 'b.title COLLATE NOCASE ASC',
  author: 'b.author COLLATE NOCASE ASC, b.title COLLATE NOCASE ASC',
  series: 'b.series COLLATE NOCASE ASC, b.series_index ASC, b.title COLLATE NOCASE ASC',
  lastread: 'ub.last_read_at DESC, b.added_at DESC',
  size: 'b.file_size DESC',
};

/**
 * opts: q, kind (book|comic), format, tag, filter
 *   (favorites|want|finished|reading|mine|public), shelfId, sort, limit, offset
 */
function listBooks(uid, opts = {}) {
  const where = [VISIBLE];
  const p = { uid };

  if (opts.kind === 'book' || opts.kind === 'comic') {
    where.push('b.kind = @kind');
    p.kind = opts.kind;
  }
  if (opts.format) {
    where.push('b.format = @format');
    p.format = String(opts.format).toLowerCase();
  }
  if (opts.tag) {
    where.push(`(',' || b.tags || ',') LIKE @tag ESCAPE '\\'`);
    p.tag = `%,${likeEscape(String(opts.tag).trim())},%`;
  }
  if (opts.shelfId) {
    where.push(
      `EXISTS (SELECT 1 FROM shelf_books sb JOIN shelves s ON s.id = sb.shelf_id
               WHERE sb.book_id = b.id AND s.id = @shelfId AND s.user_id = @uid)`
    );
    p.shelfId = Number(opts.shelfId);
  }

  switch (opts.filter) {
    case 'favorites': where.push('COALESCE(ub.favorite, 0) = 1'); break;
    case 'want':      where.push('COALESCE(ub.want, 0) = 1'); break;
    case 'finished':  where.push('COALESCE(ub.finished, 0) = 1'); break;
    case 'reading':   where.push('ub.last_read_at IS NOT NULL AND COALESCE(ub.finished, 0) = 0'); break;
    case 'mine':      where.push('b.owner_id = @uid'); break;
    case 'public':    where.push(`b.visibility = 'public'`); break;
  }

  const text = String(opts.q || '').trim();
  if (text) {
    const parts = [`b.title LIKE @like ESCAPE '\\'`, `b.author LIKE @like ESCAPE '\\'`];
    p.like = `%${likeEscape(text)}%`;
    const tokens = ftsTokens(text);
    if (tokens.length) {
      parts.unshift('b.id IN (SELECT rowid FROM books_fts WHERE books_fts MATCH @fts)');
      p.fts = tokens.map((t) => `"${t}"*`).join(' ');
    }
    where.push(`(${parts.join(' OR ')})`);
  }

  let order = SORTS[opts.sort];
  if (!order) order = text ? `(b.title LIKE @like ESCAPE '\\') DESC, ${SORTS.recent}` : SORTS.recent;

  const limit = Math.min(Math.max(parseInt(opts.limit, 10) || 60, 1), 200);
  const offset = Math.max(parseInt(opts.offset, 10) || 0, 0);
  const whereSql = where.join(' AND ');

  const total = db.prepare(`SELECT COUNT(*) AS c ${FROM_BOOKS} WHERE ${whereSql}`).get(p).c;
  const items = db
    .prepare(`SELECT ${BOOK_COLS} ${FROM_BOOKS} WHERE ${whereSql} ORDER BY ${order} LIMIT ${limit} OFFSET ${offset}`)
    .all(p)
    .map((r) => mapBook(r, uid));

  return { items, total, limit, offset };
}

/** All the rows for the dashboard in one call. */
function dashboard(uid) {
  const row = (opts) => {
    const { items, total } = listBooks(uid, { limit: 20, ...opts });
    return { items, total };
  };
  const processing = db
    .prepare(
      `SELECT ${BOOK_COLS} ${FROM_BOOKS}
       WHERE b.owner_id = @uid AND b.status != 'ready' ORDER BY b.added_at DESC LIMIT 50`
    )
    .all({ uid })
    .map((r) => mapBook(r, uid));

  return {
    processing,
    continue: row({ filter: 'reading', sort: 'lastread' }),
    recent: row({ sort: 'recent' }),
    favorites: row({ filter: 'favorites', sort: 'recent' }),
    want: row({ filter: 'want', sort: 'recent' }),
    public: row({ filter: 'public', sort: 'recent' }),
    comics: row({ kind: 'comic', sort: 'recent' }),
    finished: row({ filter: 'finished', sort: 'lastread' }),
  };
}

/* ------------------------------------------------------------------ *
 * Per-user flags + reading progress
 * ------------------------------------------------------------------ */
const FLAGS = new Set(['favorite', 'want', 'finished']);

function setFlag(uid, bookId, flag, value) {
  if (!FLAGS.has(flag)) throw httpError(400, 'Unknown flag');
  q(
    `INSERT INTO user_books (user_id, book_id, ${flag}, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (user_id, book_id) DO UPDATE SET ${flag} = excluded.${flag}, updated_at = excluded.updated_at`
  ).run(uid, bookId, value ? 1 : 0, Date.now());
}

function getProgress(uid, bookId) {
  const r = q('SELECT locator, percent, last_read_at FROM user_books WHERE user_id = ? AND book_id = ?').get(uid, bookId);
  if (!r || r.locator == null) return null;
  return { locator: parseJSON(r.locator), percent: r.percent, updatedAt: r.last_read_at };
}

function saveProgress(uid, bookId, { locator, percent, finished }) {
  const now = Date.now();
  q(
    `INSERT INTO user_books (user_id, book_id, locator, percent, finished, last_read_at, updated_at)
     VALUES (@uid, @bid, @loc, @pct, COALESCE(@fin, 0), @now, @now)
     ON CONFLICT (user_id, book_id) DO UPDATE SET
       locator = excluded.locator,
       percent = excluded.percent,
       finished = COALESCE(@fin, finished),
       last_read_at = @now,
       updated_at = @now`
  ).run({
    uid,
    bid: bookId,
    loc: JSON.stringify(locator ?? null),
    pct: percent,
    fin: finished === undefined ? null : finished ? 1 : 0,
    now,
  });
}

/* ------------------------------------------------------------------ *
 * Reader settings (one JSON blob per user)
 * ------------------------------------------------------------------ */
function getSettings(uid) {
  const r = q('SELECT data FROM settings WHERE user_id = ?').get(uid);
  return r ? parseJSON(r.data, {}) || {} : {};
}

function saveSettings(uid, obj) {
  q(
    `INSERT INTO settings (user_id, data, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`
  ).run(uid, JSON.stringify(obj), Date.now());
}

/* ------------------------------------------------------------------ *
 * Shelves (custom collections)
 * ------------------------------------------------------------------ */
function listShelves(uid) {
  return q(
    `SELECT s.id, s.name, (SELECT COUNT(*) FROM shelf_books sb WHERE sb.shelf_id = s.id) AS count
     FROM shelves s WHERE s.user_id = ? ORDER BY s.name COLLATE NOCASE`
  ).all(uid);
}

function createShelf(uid, name) {
  try {
    const id = Number(q('INSERT INTO shelves (user_id, name, created_at) VALUES (?, ?, ?)').run(uid, name, Date.now()).lastInsertRowid);
    return { id, name, count: 0 };
  } catch (e) {
    if (isConstraint(e)) throw httpError(409, 'You already have a shelf with that name');
    throw e;
  }
}

function renameShelf(uid, shelfId, name) {
  try {
    return q('UPDATE shelves SET name = ? WHERE id = ? AND user_id = ?').run(name, shelfId, uid).changes > 0;
  } catch (e) {
    if (isConstraint(e)) throw httpError(409, 'You already have a shelf with that name');
    throw e;
  }
}

function deleteShelf(uid, shelfId) {
  return q('DELETE FROM shelves WHERE id = ? AND user_id = ?').run(shelfId, uid).changes > 0;
}

const shelfOwned = (uid, shelfId) => !!q('SELECT 1 FROM shelves WHERE id = ? AND user_id = ?').get(shelfId, uid);

function addToShelf(uid, shelfId, bookId) {
  if (!shelfOwned(uid, shelfId)) return false;
  q('INSERT OR IGNORE INTO shelf_books (shelf_id, book_id, added_at) VALUES (?, ?, ?)').run(shelfId, bookId, Date.now());
  return true;
}

function removeFromShelf(uid, shelfId, bookId) {
  if (!shelfOwned(uid, shelfId)) return false;
  q('DELETE FROM shelf_books WHERE shelf_id = ? AND book_id = ?').run(shelfId, bookId);
  return true;
}

/* ------------------------------------------------------------------ *
 * Stats
 * ------------------------------------------------------------------ */
function stats() {
  return {
    users: q('SELECT COUNT(*) AS c FROM users').get().c,
    books: q('SELECT COUNT(*) AS c FROM books').get().c,
    publicBooks: q(`SELECT COUNT(*) AS c FROM books WHERE source = 'public'`).get().c,
    pending: q(`SELECT COUNT(*) AS c FROM books WHERE approval = 'pending'`).get().c,
    failed: q(`SELECT COUNT(*) AS c FROM books WHERE status = 'error'`).get().c,
    bytes: q('SELECT COALESCE(SUM(file_size), 0) AS n FROM books').get().n,
    sessions: q('SELECT COUNT(*) AS c FROM sessions WHERE expires_at > ?').get(Date.now()).c,
  };
}

/* ---------------- Series ---------------- */
function findFolderSeries(ownerId, folder) {
  return q('SELECT * FROM series WHERE owner_id IS ? AND folder = ?').get(ownerId, folder);
}

function findNamedSeries(ownerId, key, kind) {
  return q('SELECT * FROM series WHERE owner_id IS ? AND name_key = ? AND kind = ? ORDER BY folder IS NULL')
    .get(ownerId, key, kind);
}

function createSeries({ ownerId, name, key, kind, folder = null }) {
  const id = Number(
    q('INSERT INTO series (owner_id, name, name_key, kind, folder) VALUES (?, ?, ?, ?, ?)')
      .run(ownerId, name, key, kind, folder).lastInsertRowid
  );
  return q('SELECT * FROM series WHERE id = ?').get(id);
}

function setSeriesFolder(id, folder) {
  q('UPDATE series SET folder = ? WHERE id = ?').run(folder, id);
}

function pruneSeries() {
  q('DELETE FROM series WHERE id NOT IN (SELECT series_id FROM books WHERE series_id IS NOT NULL)').run();
}

/** Series with at least 2 visible books, or 1 if it came from a folder or manual grouping. */
function listSeries(uid) {
  return q(
    `SELECT s.id, s.name, s.kind, s.description, s.author, COUNT(*) AS count
     FROM series s JOIN books b ON b.series_id = s.id
     WHERE ${VISIBLE}
     GROUP BY s.id
     HAVING COUNT(*) > 1 OR s.folder IS NOT NULL OR SUM(b.series_source = 'manual') > 0
     ORDER BY s.name COLLATE NOCASE`
  ).all({ uid });
}

function seriesBooks(seriesId, uid) {
  return q(
    `SELECT ${BOOK_COLS} ${FROM_BOOKS} WHERE b.series_id = @seriesId AND ${VISIBLE}
     ORDER BY b.series_index IS NULL, b.series_index, b.title COLLATE NOCASE`
  ).all({ seriesId, uid }).map((r) => mapBook(r, uid));
}

function getSeries(id) {
  return q('SELECT * FROM series WHERE id = ?').get(id);
}

/** Every book id in a series (no access check; routes.js checks permission first). */
function seriesBookRows(id) {
  return q('SELECT id FROM books WHERE series_id = ?').all(id);
}

const SERIES_WRITABLE = ['name', 'name_key', 'description', 'author', 'tags', 'language', 'edited_by'];

function updateSeries(id, fields) {
  const cols = SERIES_WRITABLE.filter((k) => k in fields);
  if (!cols.length) return false;
  return db
    .prepare(`UPDATE series SET ${cols.map((c) => `${c} = @${c}`).join(', ')} WHERE id = @id`)
    .run({ ...Object.fromEntries(cols.map((c) => [c, fields[c]])), id }).changes > 0;
}

const mergeLocks = (current, keys) =>
  [...new Set([...String(current || '').split(',').filter(Boolean), ...keys])].join(',');

/**
 * Apply a Gemini series result in one transaction.
 *  fields : { name, author, description, tags, language }  -> series row AND every book
 *  rows   : [{ bookId, title, index }]                     -> only when renameBooks
 * Every applied field is locked so a reprocess can never overwrite it.
 * Caller (routes.js) sanitizes and length-caps everything first; ids are re-checked here.
 */
function applySeriesIdentify({ seriesId, fields = {}, rows = [], renameBooks = false, adminId = null }) {
  const s = getSeries(seriesId);
  if (!s) throw httpError(404, 'Series not found');

  const members = seriesBookRows(seriesId).map((r) => r.id);
  const memberSet = new Set(members);

  const shared = {};
  for (const k of ['author', 'description', 'tags', 'language']) {
    if (k in fields) shared[k] = fields[k];
  }
  const name = typeof fields.name === 'string' ? fields.name.trim() : '';
  if (name) shared.series = name;
  const sharedLocks = Object.keys(shared);

  const accepted = [];
  if (renameBooks) {
    const seen = new Set();
    for (const r of Array.isArray(rows) ? rows : []) {
      const id = Number(r && r.bookId);
      if (!Number.isInteger(id) || !memberSet.has(id) || seen.has(id)) continue;
      const title = typeof r.title === 'string' ? r.title.trim() : '';
      const index = r.index === null || r.index === '' || r.index === undefined ? null : Number(r.index);
      if (!title && (index === null || !Number.isFinite(index))) continue;
      seen.add(id);
      accepted.push({ id, title, index: Number.isFinite(index) ? index : null });
    }
  }

  db.transaction(() => {
    const sf = { edited_by: adminId };
    if (name) {
      sf.name = name;
      sf.name_key = nameKey(name);
    }
    for (const k of ['author', 'description', 'tags', 'language']) {
      if (k in fields) sf[k] = fields[k];
    }
    updateSeries(seriesId, sf);

    if (sharedLocks.length) {
      for (const id of members) {
        const cur = q('SELECT locked FROM books WHERE id = ?').get(id);
        updateBook(id, {
          ...shared,
          series_source: 'manual',
          edited_by: adminId,
          locked: mergeLocks(cur && cur.locked, sharedLocks),
        });
      }
    }

    for (const r of accepted) {
      const cur = q('SELECT locked FROM books WHERE id = ?').get(r.id);
      const f = { edited_by: adminId, locked: mergeLocks(cur && cur.locked, ['title', 'series_index']) };
      if (r.title) f.title = r.title;
      if (r.index !== null) f.series_index = r.index;
      updateBook(r.id, f);
    }
  })();

  return { seriesId, books: members.length, renamed: accepted.length };
}

module.exports = {
  init, close, kindOf,
  // users + sessions
  createUser, ensureAdmin, verifyLogin, checkPassword, setPassword,
  getUserById, getUserByName, listUsers,
  booksOwnedBy, deleteUser, storageUsed,
  createSession, getUserBySession, deleteSession, deleteUserSessions, purgeExpiredSessions,
  // books
  insertBook, updateBook, deleteBook, getBook, getBooks, getBookRow, getBookRowAny,
  findByHash, publicBookRows, listBooks, dashboard,
  ftsUpsert,
  // review
  pendingQueue, setApproval,
  // per user
  setFlag, getProgress, saveProgress, getSettings, saveSettings,
  // shelves
  listShelves, createShelf, renameShelf, deleteShelf, addToShelf, removeFromShelf,
  // series
  findFolderSeries, findNamedSeries, createSeries, setSeriesFolder, pruneSeries, listSeries, seriesBooks,
  getSeries, seriesBookRows, updateSeries, applySeriesIdentify,
  stats,
};