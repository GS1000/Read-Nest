'use strict';
require('dotenv').config();

const fs = require('fs');
const path = require('path');
const express = require('express');
const compression = require('compression');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');

/* ------------------------------------------------------------------ *
 * Config
 * ------------------------------------------------------------------ */
const env = process.env;
const bool = (v, d) => (v === undefined || v === '' ? d : /^(1|true|yes|on)$/i.test(v));
const int = (v, d) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : d;
};

const ROOT = __dirname;
const DATA_DIR = path.resolve(ROOT, env.DATA_DIR || './data');

const config = {
  root: ROOT,
  port: int(env.PORT, 3000),
  host: env.HOST || '0.0.0.0',
  trustProxy: bool(env.TRUST_PROXY, false),
  registration: (env.REGISTRATION || 'open').toLowerCase(), // open | closed
  sessionDays: int(env.SESSION_DAYS, 30),
  authRateLimit: int(env.AUTH_RATE_LIMIT, 30),
  maxUploadBytes: int(env.MAX_UPLOAD_MB, 500) * 1024 * 1024,
  userQuotaBytes: int(env.USER_QUOTA_MB, 0) * 1024 * 1024, // 0 = unlimited
  publicFolders: Object.keys(env)
    .filter((k) => /^PUBLIC_FOLDER\d*$/.test(k))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .map((k) => env[k])
    .filter(Boolean)
    .map((p) => path.resolve(ROOT, p)),
  enableCalibre: bool(env.ENABLE_CALIBRE_FALLBACK, true),
  enableOpds: bool(env.ENABLE_OPDS, true),

  // The one and only admin. Never stored anywhere else, never editable in the UI.
  admin: {
    username: String(env.ADMIN_USERNAME || '').trim(),
    password: String(env.ADMIN_PASSWORD || ''),
  },

  // Identify (Phase 5). Missing key = feature disabled, everything else works.
  gemini: {
    apiKey: String(env.GEMINI_API_KEY || '').trim(),
    // Check the current model names in Google's docs; override with GEMINI_MODEL.
    model: String(env.GEMINI_MODEL || 'gemini-2.5-flash').trim(),
    grounding: bool(env.GEMINI_GROUNDING, false),
    timeoutMs: int(env.GEMINI_TIMEOUT_MS, 60000),
    batchSize: int(env.GEMINI_BATCH_SIZE, 60),
    rateLimit: int(env.GEMINI_RATE_LIMIT, 10), // requests per minute
  },

  paths: {
    data: DATA_DIR,
    db: path.join(DATA_DIR, 'app.db'),
    books: path.join(DATA_DIR, 'books'),
    covers: path.join(DATA_DIR, 'covers'),
    cache: path.join(DATA_DIR, 'cache'),
    logs: path.join(DATA_DIR, 'logs'),
    web: path.join(ROOT, 'public'),
  },
};

/* ------------------------------------------------------------------ *
 * Fail fast: no admin means nobody can approve uploads
 * ------------------------------------------------------------------ */
if (!config.admin.username || !config.admin.password) {
  console.error(
    '\n[startup] Refusing to start.\n' +
      '          ADMIN_USERNAME and ADMIN_PASSWORD must both be set in .env.\n' +
      '          Example:\n' +
      '            ADMIN_USERNAME=admin\n' +
      '            ADMIN_PASSWORD=a-long-random-password\n'
  );
  process.exit(1);
}
if (config.admin.password.length < 12) {
  console.warn('[startup] ADMIN_PASSWORD is short. The login endpoint is internet-facing — use a long one.');
}

// Create runtime folders (safe to run every start)
for (const p of [
  config.paths.data,
  config.paths.books,
  config.paths.covers,
  config.paths.cache,
  config.paths.logs,
]) {
  fs.mkdirSync(p, { recursive: true });
}

/* ------------------------------------------------------------------ *
 * Modules
 * ------------------------------------------------------------------ */
const db = require('./db');
const formats = require('./formats');
const library = require('./library');
const buildRoutes = require('./routes');

db.init(config);
formats.init(config);
library.init(config, db, formats);

/* ------------------------------------------------------------------ *
 * Session cookie helpers (HTTP only, so no "secure" flag)
 * ------------------------------------------------------------------ */
const COOKIE_NAME = 'nrw_sid';

function setSessionCookie(res, token) {
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: false,
    path: '/',
    maxAge: config.sessionDays * 24 * 60 * 60 * 1000,
  });
}

function clearSessionCookie(res) {
  res.clearCookie(COOKIE_NAME, { path: '/' });
}

/* ------------------------------------------------------------------ *
 * App + middleware
 * ------------------------------------------------------------------ */
const app = express();
app.disable('x-powered-by');
if (config.trustProxy) app.set('trust proxy', 1);

app.use(compression());
app.use(cookieParser());

// Light security headers (no CSP here: book content gets its own sandbox in routes.js)
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  next();
});

// Attach the logged-in user (if any) to every request
app.use((req, res, next) => {
  const token = req.cookies[COOKIE_NAME];
  req.sessionToken = token || null;
  req.user = token ? db.getUserBySession(token) : null;
  next();
});

function requireAuth(req, res, next) {
  if (req.user) return next();
  res.status(401).json({ error: 'Not logged in' });
}

// JSON bodies are small (login, settings, progress). Uploads are handled by multer in routes.js.
app.use(express.json({ limit: '1mb' }));

// Brute-force protection on login/register only
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: config.authRateLimit,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  message: { error: 'Too many attempts. Try again in a few minutes.' },
});
app.use('/api/auth/login', authLimiter);
app.use('/api/auth/register', authLimiter);

/* ------------------------------------------------------------------ *
 * Routes
 * ------------------------------------------------------------------ */
app.get('/health', (req, res) => res.json({ ok: true }));

app.use(
  buildRoutes({
    config,
    db,
    library,
    formats,
    requireAuth,
    setSessionCookie,
    clearSessionCookie,
    COOKIE_NAME,
  })
);

/* ------------------------------------------------------------------ *
 * Front end: always revalidate, so a deploy is never stuck in cache
 * ------------------------------------------------------------------ */
const FRONTEND_CACHE_CONTROL = 'no-cache, must-revalidate';

function setFrontendNoCache(res) {
  res.setHeader('Cache-Control', FRONTEND_CACHE_CONTROL);
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
}

function sendSpaIndex(res) {
  setFrontendNoCache(res);
  return res.sendFile(path.join(config.paths.web, 'index.html'), {
    cacheControl: false,
    etag: true,
    lastModified: true,
  });
}

app.use(
  express.static(config.paths.web, {
    index: 'index.html',
    maxAge: 0,
    etag: true,
    lastModified: true,
    setHeaders(res) {
      setFrontendNoCache(res);
    },
  })
);

// Unknown API path -> JSON 404
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

// Anything else -> SPA shell (client-side router handles it)
app.get('/{*splat}', (req, res, next) => {
  if (req.method !== 'GET' || req.path.startsWith('/opds')) return next();
  sendSpaIndex(res);
});

/* ------------------------------------------------------------------ *
 * Error handler
 * ------------------------------------------------------------------ */
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  let status = err.status || err.statusCode || 500;
  let message = status >= 500 ? 'Server error' : err.message;

  if (err.code === 'LIMIT_FILE_SIZE') {
    status = 413;
    message = 'File is too large';
  } else if (err.type === 'entity.too.large') {
    status = 413;
    message = 'Request is too large';
  } else if (err.type === 'entity.parse.failed') {
    status = 400;
    message = 'Invalid JSON';
  }

  if (status >= 500) console.error(`[error] ${req.method} ${req.originalUrl}`, err);
  if (res.headersSent) return next(err);
  res.status(status).json({ error: message });
});

/* ------------------------------------------------------------------ *
 * Start (admin must exist before we accept any request)
 * ------------------------------------------------------------------ */
let server = null;
let sessionTimer = null;

async function start() {
  try {
    const admin = await db.ensureAdmin(config.admin.username, config.admin.password);
    console.log(`Admin account: ${admin.username}`);
  } catch (e) {
    console.error('[startup] Could not create the admin account:', e.message);
    process.exit(1);
  }

  server = app.listen(config.port, config.host, () => {
    console.log(`Novel_Read_Web running at http://${config.host}:${config.port}`);
    console.log(`Data folder:    ${config.paths.data}`);
    console.log(`Public folders: ${config.publicFolders.join(', ') || '(disabled)'}`);
    console.log(`Registration:   ${config.registration}`);
    console.log(`Gemini:         ${config.gemini.apiKey ? config.gemini.model : '(not configured)'}`);

    Promise.resolve()
      .then(() => library.startPublicFolder())
      .catch((e) => console.error('[public-folder] failed to start:', e));
  });

  // Clean up expired sessions now and every hour
  db.purgeExpiredSessions();
  sessionTimer = setInterval(() => db.purgeExpiredSessions(), 60 * 60 * 1000);
  sessionTimer.unref();
}

start();

/* ------------------------------------------------------------------ *
 * Graceful shutdown (systemd sends SIGTERM)
 * ------------------------------------------------------------------ */
let closing = false;

function shutdown(signal) {
  if (closing) return;
  closing = true;
  console.log(`\n${signal} received, shutting down...`);

  const force = setTimeout(() => process.exit(1), 10000);
  force.unref();

  const finish = async () => {
    try {
      clearInterval(sessionTimer);
      await library.stop();
      db.close();
    } catch (e) {
      console.error('[shutdown]', e);
    }
    process.exit(0);
  };

  if (!server) return finish();
  server.close(finish);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));
process.on('uncaughtException', (e) => {
  console.error('[uncaughtException]', e);
  shutdown('uncaughtException');
});