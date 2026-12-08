'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const { nameKey, parseName, folderName, cleanFolder } = require('./series');

let config;
let db;
let formats;
let watcher = null;
let rescanTimer = null;
let debounce = null;
let scanning = false;
let scanAgain = false;
let stopped = false;

function init(cfg, database, fmt) {
  config = cfg;
  db = database;
  formats = fmt;
}

/* ------------------------------------------------------------------ *
 * Paths
 * ------------------------------------------------------------------ */
const originalFile = (row) => (row.source === 'public' ? row.file_path : path.join(config.paths.books, row.file_path));

function readableFile(row) {
  if (row.repaired_path) {
    const p = path.join(config.paths.cache, row.repaired_path);
    if (fs.existsSync(p)) return p;
  }
  return originalFile(row);
}

function coverFile(row) {
  if (!row.cover_path) return null;
  const p = path.join(config.paths.covers, row.cover_path);
  return fs.existsSync(p) ? p : null;
}

const titleFromName = (name) =>
  path.basename(name).replace(/(\.fb2)?\.[^.]+$/i, '').replace(/_+/g, ' ').trim() || 'Untitled';

/* ------------------------------------------------------------------ *
 * Series assignment (folder / metadata / filename priority)
 * ------------------------------------------------------------------ */
function publicFolderOf(file) {
  for (const root of config.publicFolders) {
    const rel = path.relative(root, file);
    if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
    const dir = path.dirname(rel);
    if (dir === '.') return null;
    // Prefix the root number so equal names in different roots stay separate
    return `${config.publicFolders.indexOf(root)}/${dir.split(path.sep).join('/')}`;
  }
  return null;
}

/** Priority: manual > folder > book metadata > filename */
function assignSeries(id) {
  const b = db.getBookRowAny(id);
  if (!b || b.series_source === 'manual') return;

  const parsed = parseName(b.original_name || b.file_path);
  // Public folders carry a root number, which is not part of the name
  const shown = b.folder && b.source === 'public' ? b.folder.replace(/^\d+\//, '') : b.folder;
  const source = b.folder ? 'folder' : b.series ? 'metadata' : parsed.series ? 'filename' : null;
  if (!source) return;

  const name = source === 'folder' ? folderName(shown) : b.series || parsed.series;
  const key = nameKey(name);
  if (!key) return;

  const ownerId = b.owner_id;
  let s = b.folder ? db.findFolderSeries(ownerId, b.folder) : db.findNamedSeries(ownerId, key, b.kind);

  if (!s && b.folder) {
    const loose = db.findNamedSeries(ownerId, key, b.kind);
    if (loose && !loose.folder) {
      db.setSeriesFolder(loose.id, b.folder);
      s = loose;
    }
  }
  if (!s) s = db.createSeries({ ownerId, name, key, kind: b.kind, folder: b.folder });

  const fields = { series_id: s.id, series_source: source };
  // Keep the raw metadata value unless the folder overrides it
  if (source === 'folder') fields.series = s.name;
  if (b.series_index == null && parsed.volume != null) fields.series_index = parsed.volume;

  db.updateBook(id, fields);
  db.pruneSeries();
}

/* ------------------------------------------------------------------ *
 * Processing queue (one book at a time keeps the server responsive)
 * ------------------------------------------------------------------ */
let queue = Promise.resolve();

function enqueue(id) {
  queue = queue
    .then(() => new Promise((r) => setImmediate(r)))
    .then(() => (stopped ? null : processOne(id)))
    .catch((e) => console.error('[process]', id, e));
}

async function processOne(id) {
  const row = db.getBookRowAny(id);
  if (!row) return;

  try {
    const out = await formats.processBook(row, originalFile(row));
    const now = db.getBookRowAny(id); // may have been edited or deleted meanwhile
    if (!now) return removeFiles(row);

    const fields = {
      status: 'ready',
      error: null,
      page_count: out.pageCount,
      // Comics only. formats.js starts returning this in Phase 4; until then it stays null.
      page_sizes: Array.isArray(out.pageSizes) && out.pageSizes.length ? JSON.stringify(out.pageSizes) : null,
      health: { issues: out.issues },
      repaired_path: out.repaired ? path.relative(config.paths.cache, out.repaired) : null,
    };

    // Never overwrite what the user has already edited
    const m = out.meta || {};
    if (m.title && now.title === titleFromName(now.original_name || now.file_path)) fields.title = m.title.slice(0, 500);
    for (const [key, max] of [['author', 500], ['series', 500], ['description', 20000], ['language', 20], ['tags', 1000]]) {
      if (m[key] && !now[key]) fields[key] = String(m[key]).slice(0, max);
    }
    if (m.series_index != null && now.series_index == null) fields.series_index = m.series_index;

    // Respect user-locked fields
    for (const k of String(now.locked || '').split(',')) delete fields[k];

    if (out.cover && out.cover.buffer && out.cover.buffer.length) {
      const ext = /^(jpe?g|png|gif|webp|avif|bmp)$/i.test(out.cover.ext) ? out.cover.ext.toLowerCase() : 'jpg';
      fields.cover_path = `${id}.${ext}`;
      await fs.promises.writeFile(path.join(config.paths.covers, fields.cover_path), out.cover.buffer);
    }

    db.updateBook(id, fields);
    assignSeries(id);

    const b = db.getBookRowAny(id);
    db.ftsUpsert(id, { ...b, body: out.text });
  } catch (e) {
    const expected = e.status && e.status < 500;
    if (!expected) console.error('[process]', row.original_name, e);
    if (db.getBookRowAny(id)) {
      db.updateBook(id, { status: 'error', error: expected ? e.message : 'This file could not be processed' });
      assignSeries(id);
    }
  }
}

function reprocess(row) {
  db.updateBook(row.id, { status: 'processing', error: null });
  enqueue(row.id);
}

/* ------------------------------------------------------------------ *
 * Uploads
 * ------------------------------------------------------------------ */
async function hashFile(file) {
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(file), hash);
  return hash.digest('hex');
}

async function moveFile(from, to) {
  try {
    await fs.promises.rename(from, to);
  } catch (e) {
    if (e.code !== 'EXDEV') throw e;
    await fs.promises.copyFile(from, to);
    await fs.promises.rm(from, { force: true });
  }
}

/** Only public uploads by regular users need approval. */
function approvalFor(userId, visibility) {
  if (visibility !== 'public') return 'approved';
  const user = db.getUserById(userId);
  return user && user.isAdmin ? 'approved' : 'pending';
}

/** The server alone decides where files are stored: data/books/<userId>/<random>.<ext> */
async function ingestUpload({ userId, tmpPath, originalName, visibility, relativePath }) {
  const name = path.basename(originalName).slice(-200);
  const folder = cleanFolder(path.posix.dirname(cleanFolder(relativePath))) || null;
  const { size } = await fs.promises.stat(tmpPath);

  if (!size) {
    const e = new Error('File is empty');
    e.status = 400;
    throw e;
  }

  const hash = await hashFile(tmpPath);
  const existing = db.findByHash(hash, userId);
  if (existing) {
    if (folder && existing.series_source !== 'manual') {
      db.updateBook(existing.id, { folder });
      assignSeries(existing.id);
    }
    return { id: existing.id, duplicate: true };
  }

  const format = formats.detect(tmpPath, name);
  const rel = path.join(String(userId), `${crypto.randomBytes(16).toString('hex')}.${format}`);
  const target = path.join(config.paths.books, rel);
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  await moveFile(tmpPath, target);

  let id;
  try {
    id = db.insertBook({
      owner_id: userId,
      source: 'upload',
      visibility,
      approval: approvalFor(userId, visibility),
      title: titleFromName(name),
      format,
      file_path: rel,
      folder,
      file_size: size,
      hash,
      content_hash: hash,
      original_name: name,
    });
  } catch (e) {
    await fs.promises.rm(target, { force: true });
    throw e;
  }

  enqueue(id);
  return { id };
}

/** Deletes everything we created. Files in the public folder are never deleted. */
async function removeFiles(row) {
  const rm = (p) => fs.promises.rm(p, { force: true });
  if (row.source === 'upload') await rm(originalFile(row));
  if (row.cover_path) await rm(path.join(config.paths.covers, row.cover_path));
  await rm(path.join(config.paths.cache, 'repaired', `${row.id}.epub`));
  await rm(path.join(config.paths.cache, 'repaired', `${row.id}.pdf`));
  formats.clearCache(row.id);
}

/* ------------------------------------------------------------------ *
 * Public folder
 * ------------------------------------------------------------------ */
const supported = (name) => formats.SUPPORTED.includes(path.extname(name).slice(1).toLowerCase()) || /\.fb2\.zip$/i.test(name);

async function listFiles(dir, result) {
  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (e) {
    console.error('[public-folder] cannot read', dir, e.code);
    result.complete = false;
    return result;
  }
  for (const d of entries) {
    if (d.name.startsWith('.')) continue;
    const p = path.join(dir, d.name);
    if (d.isDirectory()) await listFiles(p, result);
    else if (d.isFile() && supported(d.name)) result.files.push(p);
  }
  return result;
}

async function scanOnce() {
  const files = [];
  let complete = true;

  for (const dir of config.publicFolders) {
    const r = await listFiles(dir, { files: [], complete: true });
    if (!r.complete) complete = false;
    files.push(...r.files);
  }

  const known = new Map(db.publicBookRows().map((r) => [r.file_path, r]));
  const present = new Set(files);
  const missing = [...known.values()].filter((r) => !present.has(r.file_path));

  for (const file of files) {
    if (stopped) return;
    try {
      const st = await fs.promises.stat(file);
      if (!st.size) continue;
      const stamp = `stat:${st.size}:${Math.round(st.mtimeMs)}`;
      const row = known.get(file);

      if (row) {
        if (row.hash !== stamp) {
          const content_hash = await hashFile(file);
          db.updateBook(row.id, { hash: stamp, content_hash, file_size: st.size, format: formats.detect(file, file) });
          reprocess(row);
        }
        continue;
      }

      const content_hash = await hashFile(file);
      const folder = publicFolderOf(file);
      const i = missing.findIndex((r) => r.content_hash === content_hash);

      if (i >= 0) {
        // Moved or renamed: keep progress, favorites, shelves and edits
        const [old] = missing.splice(i, 1);
        db.updateBook(old.id, { file_path: file, folder, hash: stamp, original_name: path.basename(file) });
        if (old.series_source !== 'manual') {
          db.updateBook(old.id, { series_id: null, series_source: null });
          // Drop a series name that came from the old folder
          if (old.series_source === 'folder') db.updateBook(old.id, { series: '' });
          assignSeries(old.id);
        }
        continue;
      }

      const id = db.insertBook({
        owner_id: null,
        source: 'public',
        visibility: 'public',
        approval: 'approved', // the public folder is curated by the server owner
        title: titleFromName(file),
        format: formats.detect(file, file),
        file_path: file,
        folder,
        content_hash,
        file_size: st.size,
        hash: stamp,
        original_name: path.basename(file),
      });
      enqueue(id);
    } catch (e) {
      console.error('[public-folder] skipped', file, e.message);
    }
  }

  // Remove vanished files, but not if the scan failed or the drive looks unmounted
  if (!complete || !files.length) return;
  for (const row of missing) {
    const old = db.deleteBook(row.id);
    if (old) await removeFiles(old);
  }
  db.pruneSeries();
}

async function scan() {
  if (scanning) {
    scanAgain = true;
    return;
  }
  scanning = true;
  try {
    do {
      scanAgain = false;
      await scanOnce();
    } while (scanAgain && !stopped);
  } finally {
    scanning = false;
  }
}

const scheduleScan = () => {
  clearTimeout(debounce);
  debounce = setTimeout(() => scan().catch((e) => console.error('[public-folder]', e)), 3000);
};

async function startPublicFolder() {
  if (!config.publicFolders.length) return;
  for (const dir of config.publicFolders) {
    await fs.promises.mkdir(dir, { recursive: true });
  }
  await scan();

  // Safety net for network drives and missed events
  rescanTimer = setInterval(scheduleScan, 15 * 60 * 1000);
  rescanTimer.unref();

  try {
    const mod = await import('chokidar');
    const chokidar = mod.default || mod;
    watcher = chokidar.watch(config.publicFolders, {
      ignoreInitial: true,
      followSymlinks: false,
      awaitWriteFinish: { stabilityThreshold: 3000, pollInterval: 500 },
    });
    watcher.on('add', scheduleScan).on('change', scheduleScan).on('unlink', scheduleScan);
    watcher.on('error', (e) => console.error('[public-folder] watcher:', e.message));
  } catch (e) {
    console.error('[public-folder] live watching unavailable:', e.message);
  }
}

async function stop() {
  stopped = true;
  clearInterval(rescanTimer);
  clearTimeout(debounce);
  if (watcher) await watcher.close();
}

module.exports = {
  init, startPublicFolder, stop,
  ingestUpload, reprocess, removeFiles,
  originalFile, readableFile, coverFile,
  assignSeries,
};