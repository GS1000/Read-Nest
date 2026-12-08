'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { execFile } = require('child_process');

let config = null;

const MAX_ENTRY = 80 * 1024 * 1024; // per file inside an archive (zip bomb guard)
const MAX_TEXT = 40 * 1024 * 1024; // largest TXT/HTML we parse
const MAX_INDEX = 2 * 1024 * 1024; // characters of body text sent to search
const HEAD_SMALL = 64 * 1024; // first try for image dimensions
const HEAD_BIG = 256 * 1024; // retry when the header sits further in

const IMG_RE = /\.(jpe?g|png|gif|webp|avif|bmp)$/i;
const HTML_RE = /\.(x?html?|htm)$/i;

const MIME = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  avif: 'image/avif', bmp: 'image/bmp', svg: 'image/svg+xml', css: 'text/css', ttf: 'font/ttf',
  otf: 'font/otf', woff: 'font/woff', woff2: 'font/woff2',
};

const extOf = (n) => path.extname(String(n)).slice(1).toLowerCase();
const mimeOf = (n) => MIME[extOf(n)] || 'application/octet-stream';
const natural = new Intl.Collator('en', { numeric: true, sensitivity: 'base' }).compare;
const isJunk = (n) => /(^|\/)(__MACOSX|\.[^/]*|Thumbs\.db|desktop\.ini)(\/|$)/i.test(n);

function fail(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function init(cfg) {
  config = cfg;
}

/* ------------------------------------------------------------------ *
 * External tools (all optional)
 * ------------------------------------------------------------------ */
function run(cmd, args, timeout = 120000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => {
      resolve({ ok: !err, code: err ? err.code : 0, missing: !!err && err.code === 'ENOENT', stdout: stdout || '' });
    });
  });
}

/* ------------------------------------------------------------------ *
 * Tolerant ZIP reader + small writer
 * ------------------------------------------------------------------ */
function readAt(fd, pos, len) {
  const b = Buffer.alloc(Math.max(len, 0));
  const n = fs.readSync(fd, b, 0, b.length, pos);
  return b.subarray(0, n);
}

function readHeadBytes(file, bytes) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    return readAt(fd, 0, bytes);
  } catch (_) {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function centralDirectory(fd, size) {
  const tail = readAt(fd, Math.max(size - 65557, 0), Math.min(size, 65557));
  const eocd = tail.lastIndexOf('PK\x05\x06', undefined, 'latin1');
  if (eocd < 0 || eocd + 22 > tail.length) return null;
  const count = tail.readUInt16LE(eocd + 10);
  const cdSize = tail.readUInt32LE(eocd + 12);
  const cdOff = tail.readUInt32LE(eocd + 16);
  if (cdOff + cdSize > size) return null;
  const cd = readAt(fd, cdOff, cdSize);
  const list = [];
  let p = 0;
  while (p + 46 <= cd.length && cd.readUInt32LE(p) === 0x02014b50) {
    const nameLen = cd.readUInt16LE(p + 28);
    list.push({
      name: cd.toString('utf8', p + 46, p + 46 + nameLen),
      method: cd.readUInt16LE(p + 10),
      csize: cd.readUInt32LE(p + 20),
      local: cd.readUInt32LE(p + 42),
    });
    p += 46 + nameLen + cd.readUInt16LE(p + 30) + cd.readUInt16LE(p + 32);
  }
  return list.length && list.length >= count ? list : null;
}

/** Recovery mode: find every local file header by scanning the whole file. */
function scanLocalHeaders(buf) {
  const sig = Buffer.from('PK\x03\x04', 'latin1');
  const list = [];
  let p = buf.indexOf(sig);
  while (p >= 0 && p + 30 <= buf.length) {
    const nameLen = buf.readUInt16LE(p + 26);
    const start = p + 30 + nameLen + buf.readUInt16LE(p + 28);
    const next = buf.indexOf(sig, p + 4);
    let csize = buf.readUInt16LE(p + 18);
    if (!csize || csize === 0xffffffff || start + csize > buf.length) {
      csize = Math.max((next < 0 ? buf.length : next) - start, 0);
    }
    list.push({ name: buf.toString('utf8', p + 30, p + 30 + nameLen), method: buf.readUInt16LE(p + 8), csize, local: p });
    p = next;
  }
  return list;
}

const zipCache = new Map();

function openZip(file) {
  const st = fs.statSync(file);
  const key = `${file}:${st.size}:${st.mtimeMs}`;
  if (zipCache.has(key)) return zipCache.get(key);

  const fd = fs.openSync(file, 'r');
  let list;
  let damaged = false;
  try {
    list = centralDirectory(fd, st.size);
  } finally {
    fs.closeSync(fd);
  }
  if (!list) {
    damaged = true;
    list = scanLocalHeaders(fs.readFileSync(file));
  }

  const entries = new Map();
  for (const e of list) {
    e.name = e.name.replace(/\\/g, '/').replace(/^\/+/, '');
    if (e.name && !e.name.endsWith('/')) entries.set(e.name, e);
  }
  const lower = new Map([...entries.keys()].map((n) => [n.toLowerCase(), n]));

  const zip = {
    damaged,
    names: [...entries.keys()],
    find: (n) => (entries.has(n) ? n : lower.get(String(n).toLowerCase())),

    /**
     * read(name)                 -> whole entry
     * read(name, { maxBytes })   -> only the first maxBytes (compressed) bytes.
     * Z_SYNC_FLUSH returns whatever can be recovered from a truncated stream,
     * which is exactly what we need to sniff image headers cheaply.
     */
    read(name, opts) {
      const e = entries.get(zip.find(name));
      if (!e) return null;
      const cap = opts && Number.isFinite(opts.maxBytes)
        ? Math.max(1, Math.min(Math.floor(opts.maxBytes), MAX_ENTRY))
        : MAX_ENTRY;
      let h;
      try {
        h = fs.openSync(file, 'r');
        const head = readAt(h, e.local, 30);
        if (head.length < 30) return null;
        const start = e.local + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
        const raw = readAt(h, start, Math.min(e.csize || cap, cap, Math.max(st.size - start, 0)));
        if (!raw.length) return null;
        if (e.method === 0) return raw;
        if (e.method !== 8) return null;
        return zlib.inflateRawSync(raw, { finishFlush: zlib.constants.Z_SYNC_FLUSH, maxOutputLength: MAX_ENTRY });
      } catch (_) {
        return null;
      } finally {
        if (h !== undefined) fs.closeSync(h);
      }
    },
  };

  if (zipCache.size >= 8) zipCache.delete(zipCache.keys().next().value);
  zipCache.set(key, zip);
  return zip;
}

const CRC = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function writeZip(file, files) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of files) {
    const n = Buffer.from(name, 'utf8');
    const store = name === 'mimetype' || IMG_RE.test(name);
    const body = store ? data : zlib.deflateRawSync(data);
    const crc = crc32(data);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x800, 6);
    lh.writeUInt16LE(store ? 0 : 8, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(body.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(n.length, 26);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    lh.copy(ch, 6, 4, 30);
    ch.writeUInt32LE(offset, 42);

    parts.push(lh, n, body);
    central.push(ch, n);
    offset += 30 + n.length + body.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  fs.writeFileSync(file, Buffer.concat([...parts, cd, end]));
}

/* ------------------------------------------------------------------ *
 * Image dimensions from the first bytes of a file
 * ------------------------------------------------------------------ */
function jpegSize(buf) {
  let p = 2;
  while (p + 4 <= buf.length) {
    if (buf[p] !== 0xff) { p++; continue; }
    let marker = buf[p + 1];
    while (marker === 0xff && p + 2 < buf.length) { p++; marker = buf[p + 1]; }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { p += 2; continue; }
    if (marker === 0xd9 || marker === 0xda) return null; // EOI / start of scan: no SOF seen
    const len = buf.readUInt16BE(p + 2);
    if (len < 2) return null;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (p + 9 > buf.length) return null;
      return [buf.readUInt16BE(p + 7), buf.readUInt16BE(p + 5)];
    }
    p += 2 + len;
  }
  return null;
}

function webpSize(buf) {
  if (buf.length < 16) return null;
  const kind = buf.toString('latin1', 12, 16);
  if (kind === 'VP8X') {
    if (buf.length < 30) return null;
    return [
      1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16)),
      1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16)),
    ];
  }
  if (kind === 'VP8 ') {
    if (buf.length < 30) return null;
    if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null;
    return [buf.readUInt16LE(26) & 0x3fff, buf.readUInt16LE(28) & 0x3fff];
  }
  if (kind === 'VP8L') {
    if (buf.length < 25 || buf[20] !== 0x2f) return null;
    const b = buf.readUInt32LE(21);
    return [(b & 0x3fff) + 1, ((b >> 14) & 0x3fff) + 1];
  }
  return null;
}

/** [width, height] or null. Only the header bytes are needed. */
function imageSize(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf.toString('latin1', 1, 4) === 'PNG') {
    return buf.length >= 24 ? [buf.readUInt32BE(16), buf.readUInt32BE(20)] : null;
  }
  if (buf.toString('latin1', 0, 3) === 'GIF') {
    return buf.length >= 10 ? [buf.readUInt16LE(6), buf.readUInt16LE(8)] : null;
  }
  if (buf[0] === 0xff && buf[1] === 0xd8) return jpegSize(buf);
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return webpSize(buf);
  if (buf[0] === 0x42 && buf[1] === 0x4d && buf.length >= 26) {
    return [Math.abs(buf.readInt32LE(18)), Math.abs(buf.readInt32LE(22))];
  }
  return null;
}

const validSize = (s) => Array.isArray(s) && s.length === 2 && s[0] > 0 && s[1] > 0 && s[0] < 100000 && s[1] < 100000;

/** Cheap header sniff for every page; yields to the event loop as it goes. */
async function collectPageSizes(pages) {
  const out = new Array(pages.length).fill(null);
  for (let i = 0; i < pages.length; i++) {
    const p = pages[i];
    if (typeof p.head === 'function') {
      let size = null;
      try {
        size = imageSize(p.head(HEAD_SMALL));
        if (!validSize(size)) size = imageSize(p.head(HEAD_BIG));
      } catch (_) {
        size = null;
      }
      out[i] = validSize(size) ? [Math.round(size[0]), Math.round(size[1])] : null;
    }
    if (i % 40 === 39) await new Promise((r) => setImmediate(r));
  }
  return out;
}

function storedSizes(row, count) {
  if (!row || !row.page_sizes) return null;
  try {
    const a = JSON.parse(row.page_sizes);
    if (!Array.isArray(a) || a.length !== count) return null;
    return a.map((v) => (validSize(v) ? [Math.round(v[0]), Math.round(v[1])] : null));
  } catch (_) {
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * Text decoding
 * ------------------------------------------------------------------ */
function tryDecode(buf, enc) {
  try {
    return new TextDecoder(enc, { fatal: true }).decode(buf);
  } catch (_) {
    return null;
  }
}

function decodeText(buf) {
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf);
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf);

  const head = buf.subarray(0, 400).toString('latin1');
  const declared = /(?:encoding|charset)\s*=\s*["']?([\w-]+)/i.exec(head);
  if (declared && !/^utf-?8$/i.test(declared[1])) {
    try {
      return new TextDecoder(declared[1]).decode(buf);
    } catch (_) {}
  }

  const utf8 = new TextDecoder('utf-8').decode(buf);
  const bad = (utf8.match(/\uFFFD/g) || []).length;
  if (bad <= utf8.length / 2000) return utf8; // valid, or only slightly damaged

  const sample = buf.subarray(0, 20000);
  const probe = (enc, re, min) => {
    const s = tryDecode(sample, enc) ?? tryDecode(sample.subarray(0, -1), enc);
    return s && (s.match(re) || []).length > s.length * min;
  };

  let enc = 'windows-1252';
  if (probe('shift_jis', /[\u3041-\u3093]/g, 0.1)) enc = 'shift_jis';
  else if (probe('gbk', /[的一是了我不人在他有这]/g, 0.04)) enc = 'gbk';
  else if (probe('big5', /[的一是了我不人在他有這]/g, 0.04)) enc = 'big5';
  else if (probe('euc-kr', /[이다는에하고]/g, 0.04)) enc = 'euc-kr';
  else if (probe('windows-1251', /[а-яА-Я]{3}/g, 0.08)) enc = 'windows-1251';
  return new TextDecoder(enc).decode(buf);
}

/* ------------------------------------------------------------------ *
 * HTML helpers + allow-list sanitizer
 * ------------------------------------------------------------------ */
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
const unent = (s) =>
  String(s).replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
    if (e[0] !== '#') return NAMED[e] ?? m;
    const c = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return c <= 0x10ffff ? String.fromCodePoint(c) : m;
  });
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const escText = (s) => s.replace(/&(?!#?\w+;)/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const strip = (s) => unent(String(s).replace(/<[^<>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

const TAGS = new Set(
  ('p div span br hr h1 h2 h3 h4 h5 h6 em strong b i u s strike small big sub sup blockquote pre code ' +
    'ul ol li dl dt dd table thead tbody tfoot tr td th caption figure figcaption img a section article ' +
    'aside header footer nav ruby rt rp center cite q abbr mark del ins').split(' ')
);
const VOID = new Set(['br', 'hr', 'img']);
const DROP = new Set(['script', 'style', 'iframe', 'object', 'noscript', 'template', 'head', 'title', 'textarea']);
const TOKEN = /<!--[\s\S]*?(?:-->|$)|<![^<>]*>|<\?[^<>]*>|<(\/?)([a-zA-Z][\w:.-]*)((?:"[^"<]*"|'[^'<]*'|[^'"<>])*)>/g;

function attrs(s) {
  const out = {};
  const re = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+)))?/g;
  let m;
  while ((m = re.exec(s))) out[m[1].toLowerCase()] = unent(m[2] ?? m[3] ?? m[4] ?? '');
  return out;
}

/** Book styles are dropped on purpose so the user's reader settings always win. */
function sanitize(html, { src = () => null, link = () => null } = {}) {
  let out = '';
  let last = 0;
  let skip = null;
  const stack = [];
  const re = new RegExp(TOKEN.source, 'g');
  let m;
  while ((m = re.exec(html))) {
    if (!skip) out += escText(html.slice(last, m.index));
    last = re.lastIndex;
    if (!m[2]) continue;

    const closing = m[1] === '/';
    let tag = m[2].toLowerCase();
    const self = /\/\s*$/.test(m[3]);

    if (skip) {
      if (closing && tag === skip) skip = null;
      continue;
    }
    if (DROP.has(tag)) {
      if (!closing && !self) skip = tag;
      continue;
    }
    if (tag === 'image') tag = 'img';
    if (!TAGS.has(tag)) continue;

    if (closing) {
      const i = stack.lastIndexOf(tag);
      if (i >= 0) while (stack.length > i) out += `</${stack.pop()}>`;
      continue;
    }

    const a = attrs(m[3]);
    let keep = '';
    if (a.id) keep += ` id="bk-${esc(a.id)}"`;
    for (const k of ['class', 'alt', 'title', 'colspan', 'rowspan', 'dir', 'lang']) {
      if (a[k]) keep += ` ${k}="${esc(a[k])}"`;
    }
    if (tag === 'img') {
      const url = src(a.src || a['xlink:href'] || a.href || (a.recindex ? `mobi:${a.recindex}` : ''));
      if (!url) continue;
      keep += ` src="${esc(url)}" loading="lazy"`;
    }
    if (tag === 'a' && a.href) {
      if (/^https?:\/\//i.test(a.href)) keep += ` href="${esc(a.href)}" target="_blank" rel="noopener noreferrer"`;
      else {
        const t = link(a.href);
        if (t) keep += ` href="#" data-chapter="${t.index}" data-anchor="${esc(t.anchor)}"`;
      }
    }
    out += `<${tag}${keep}>`;
    if (!VOID.has(tag)) {
      if (self) out += `</${tag}>`;
      else stack.push(tag);
    }
  }
  if (!skip) out += escText(html.slice(last));
  while (stack.length) out += `</${stack.pop()}>`;
  return out;
}

const firstHeading = (html) => {
  const m = /<h[1-3][^>]*>([\s\S]{1,400}?)<\/h[1-3]>/i.exec(html);
  return m ? strip(m[1]).slice(0, 120) : '';
};

/** Split a long HTML string so one chapter never freezes a phone. */
function splitBig(html, size = 60000) {
  const out = [];
  let p = 0;
  while (html.length - p > size) {
    let cut = html.indexOf('</p>', p + size);
    cut = cut < 0 || cut > p + size * 2 ? p + size : cut + 4;
    out.push(html.slice(p, cut));
    p = cut;
  }
  out.push(html.slice(p));
  return out;
}

/* ------------------------------------------------------------------ *
 * EPUB
 * ------------------------------------------------------------------ */
function resolveHref(base, href) {
  let h = String(href).split('#')[0].split('?')[0];
  try {
    h = decodeURIComponent(h);
  } catch (_) {}
  return path.posix.normalize(path.posix.join(path.posix.dirname(base), h)).replace(/^(\.\.\/|\/)+/, '');
}

const tagsOf = (xml, name) =>
  [...xml.matchAll(new RegExp(`<(?:[\\w-]+:)?${name}\\b([^<>]*)>`, 'gi'))].map((m) => attrs(m[1]));

const textOf = (xml, name) =>
  [...xml.matchAll(new RegExp(`<(?:[\\w-]+:)?${name}\\b[^<>]*>([\\s\\S]*?)</(?:[\\w-]+:)?${name}>`, 'gi'))]
    .map((m) => strip(m[1].replace(/<!\[CDATA\[|\]\]>/g, '')))
    .filter(Boolean);

/** EPUB3 belongs-to-collection (replaces calibre:series in modern files). */
function epubCollection(opf) {
  const metas = [...opf.matchAll(/<(?:[\w-]+:)?meta\b([^<>]*?)(?<!\/)>([^<]*)<\/(?:[\w-]+:)?meta>/gi)]
    .map((m) => ({ ...attrs(m[1]), text: strip(m[2]) }));
  const refine = (id, prop) =>
    (id && metas.find((x) => x.refines === `#${id}` && x.property === prop)?.text) || '';
  const col = metas.find(
    (x) => x.property === 'belongs-to-collection' && refine(x.id, 'collection-type') !== 'set'
  );
  if (!col) return {};
  return { series: col.text, index: Number(refine(col.id, 'group-position')) || null };
}

function parseEpub(file) {
  const zip = openZip(file);
  const issues = zip.damaged ? ['Damaged ZIP structure (recovered by scanning)'] : [];
  const read = (n) => {
    const b = zip.read(n);
    return b ? decodeText(b) : '';
  };

  const enc = read('META-INF/encryption.xml');
  const locked = tagsOf(enc, 'EncryptionMethod').some((a) => !/obfuscation|ns\.adobe\.com\/pdf\/enc/i.test(a.algorithm || ''));
  if (locked) throw fail(422, 'This EPUB is DRM protected and cannot be opened');
  if (!zip.find('mimetype')) issues.push('Missing mimetype file');

  const root = tagsOf(read('META-INF/container.xml'), 'rootfile')[0];
  let opfPath = root && zip.find(root['full-path']);
  if (!opfPath) {
    issues.push('Missing or broken container.xml');
    opfPath = zip.names.find((n) => /\.opf$/i.test(n));
  }
  const opf = opfPath ? read(opfPath) : '';

  const items = new Map();
  for (const a of tagsOf(opf, 'item')) {
    if (a.id && a.href) items.set(a.id, { path: resolveHref(opfPath, a.href), type: a['media-type'] || '', props: a.properties || '' });
  }

  let spine = [];
  for (const ref of tagsOf(opf, 'itemref')) {
    const it = items.get(ref.idref);
    if (!it) {
      issues.push(`Spine refers to unknown item "${ref.idref}"`);
      continue;
    }
    const real = zip.find(it.path);
    if (!real) issues.push(`Missing chapter file: ${it.path}`);
    spine.push({ path: real || it.path, missing: !real });
  }
  if (!spine.some((s) => !s.missing)) {
    issues.push('No usable spine, reading files in name order');
    spine = zip.names.filter((n) => HTML_RE.test(n) && !isJunk(n)).sort(natural).map((n) => ({ path: n }));
  }
  if (!spine.length) throw fail(422, 'No readable chapters found in this EPUB');

  const titles = new Map();
  const nav = [...items.values()].find((i) => /\bnav\b/.test(i.props));
  const ncx = [...items.values()].find((i) => i.type === 'application/x-dtbncx+xml');
  const addTitle = (base, href, label) => {
    const target = resolveHref(base, href).toLowerCase();
    if (label && !titles.has(target)) titles.set(target, label);
  };
  if (nav) {
    for (const m of read(nav.path).matchAll(/<a\b([^<>]*)>([\s\S]*?)<\/a>/gi)) {
      const a = attrs(m[1]);
      if (a.href) addTitle(nav.path, a.href, strip(m[2]));
    }
  }
  if (ncx) {
    for (const m of read(ncx.path).matchAll(/<text>([\s\S]*?)<\/text>[\s\S]*?<content\b([^<>]*)>/gi)) {
      const a = attrs(m[2]);
      if (a.src) addTitle(ncx.path, a.src, strip(m[1]));
    }
  }
  if (!titles.size) issues.push('Missing table of contents');
  spine.forEach((s, i) => {
    s.title = titles.get(s.path.toLowerCase()) || firstHeading(read(s.path)) || `Chapter ${i + 1}`;
  });

  const images = zip.names.filter((n) => IMG_RE.test(n) && !isJunk(n));
  const coverMeta = tagsOf(opf, 'meta').find((a) => a.name === 'cover');
  const coverItem =
    [...items.values()].find((i) => /cover-image/.test(i.props)) || (coverMeta && items.get(coverMeta.content));
  const coverName =
    (coverItem && zip.find(coverItem.path)) || images.find((n) => /cover/i.test(n)) || images.sort(natural)[0];

  const series = tagsOf(opf, 'meta').find((a) => a.name === 'calibre:series');
  const seriesIdx = tagsOf(opf, 'meta').find((a) => a.name === 'calibre:series_index');
  const collection = epubCollection(opf);

  const meta = {
    title: textOf(opf, 'title')[0],
    author: textOf(opf, 'creator').join(', '),
    description: textOf(opf, 'description')[0],
    language: textOf(opf, 'language')[0],
    tags: textOf(opf, 'subject').join(','),
    series: (series && series.content) || collection.series,
    series_index: (seriesIdx && Number(seriesIdx.content)) || collection.index || null,
  };

  const chapters = spine.map((s) => ({
    title: s.title,
    path: s.path,
    html: () => (s.missing ? '<p><em>This chapter is missing from the file.</em></p>' : read(s.path)),
  }));

  return {
    type: 'epub',
    zip,
    chapters,
    meta,
    issues,
    cover: coverName ? { buffer: zip.read(coverName), ext: extOf(coverName) } : null,
  };
}

/** Rebuild a clean EPUB so a broken one still opens. The original is never touched. */
function rebuildEpub(book, out) {
  const { zip, chapters, meta } = book;
  const files = [{ name: 'mimetype', data: Buffer.from('application/epub+zip') }];
  const add = (name, text) => files.push({ name, data: Buffer.from(text, 'utf8') });
  const page = (title, body) =>
    `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>${esc(title)}</title></head><body>${body}</body></html>`;
  const xhtml = (s) =>
    s.replace(/<(br|hr|img)\b([^<>]*?)\/?>/g, '<$1$2/>').replace(/&(?!(amp|lt|gt|quot|apos|#\w+);)(\w+;)?/g, (m) => esc(unent(m)));

  const chapterIndex = new Map(chapters.map((c, i) => [c.path.toLowerCase(), i]));
  const images = zip.names.filter((n) => IMG_RE.test(n) && !isJunk(n));
  const imageIndex = new Map(images.map((n, i) => [n.toLowerCase(), `img/${i}.${extOf(n)}`]));

  add('META-INF/container.xml', '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');

  chapters.forEach((c, i) => {
    const html = sanitize(c.html(), {
      src: (h) => imageIndex.get(resolveHref(c.path, h).toLowerCase()),
    }).replace(/href="#" data-chapter="\d+" data-anchor="[^"]*"/g, '');
    add(`OEBPS/c${i}.xhtml`, page(c.title, xhtml(html)));
  });

  images.forEach((n) => {
    const data = zip.read(n);
    if (data) files.push({ name: `OEBPS/${imageIndex.get(n.toLowerCase())}`, data });
  });

  add('OEBPS/nav.xhtml', page('Contents', `<nav xmlns:epub="http://www.idpf.org/2007/ops" epub:type="toc"><ol>${chapters.map((c) => `<li><a href="c${chapterIndex.get(c.path.toLowerCase())}.xhtml">${esc(c.title)}</a></li>`).join('')}</ol></nav>`));
  add(
    'OEBPS/content.opf',
    `<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">repaired-${Date.now()}</dc:identifier><dc:title>${esc(meta.title || 'Untitled')}</dc:title><dc:language>${esc(meta.language || 'en')}</dc:language></metadata>
<manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
${chapters.map((_, i) => `<item id="c${i}" href="c${i}.xhtml" media-type="application/xhtml+xml"/>`).join('')}
${[...imageIndex.values()].map((h, i) => `<item id="i${i}" href="${h}" media-type="${mimeOf(h)}"/>`).join('')}</manifest>
<spine>${chapters.map((_, i) => `<itemref idref="c${i}"/>`).join('')}</spine></package>`
  );
  writeZip(out, files);
}

/* ------------------------------------------------------------------ *
 * FB2, TXT, HTML
 * ------------------------------------------------------------------ */
function parseFb2(file) {
  let buf = fs.readFileSync(file);
  if (buf.subarray(0, 2).toString() === 'PK') {
    const zip = openZip(file);
    buf = zip.read(zip.names.find((n) => /\.fb2$/i.test(n)) || zip.names[0]);
  }
  if (!buf) throw fail(422, 'This FB2 file is unreadable');
  const xml = decodeText(buf);

  const binaries = new Map();
  for (const m of xml.matchAll(/<binary\b([^<>]*)>([^<]*)/gi)) {
    const a = attrs(m[1]);
    if (a.id) binaries.set(a.id, { data: m[2], mime: a['content-type'] || mimeOf(a.id) });
  }

  const info = (/<title-info>([\s\S]*?)<\/title-info>/i.exec(xml) || [])[1] || '';
  const author = [...info.matchAll(/<author>([\s\S]*?)<\/author>/gi)]
    .map((m) => ['first-name', 'middle-name', 'last-name', 'nickname'].map((t) => textOf(m[1], t)[0]).filter(Boolean).join(' '))
    .join(', ');
  const seq = tagsOf(info, 'sequence')[0];

  const body = xml.replace(/<description>[\s\S]*?<\/description>/i, '').replace(/<binary\b[\s\S]*?(<\/binary>|$)/gi, '');
  const toHtml = (s) =>
    s
      .replace(/<image\b([^<>]*?)\/?>/gi, (_, a) => `<img src="${esc((attrs(a)['l:href'] || attrs(a)['xlink:href'] || '').replace('#', 'fb2:'))}">`)
      .replace(/<title>/gi, '<h2>').replace(/<\/title>/gi, '</h2>')
      .replace(/<subtitle>/gi, '<h3>').replace(/<\/subtitle>/gi, '</h3>')
      .replace(/<emphasis>/gi, '<em>').replace(/<\/emphasis>/gi, '</em>')
      .replace(/<empty-line\s*\/>/gi, '<br>')
      .replace(/<v>/gi, '<p>').replace(/<\/v>/gi, '</p>')
      .replace(/<(\/?)(epigraph|poem|annotation)\b[^<>]*>/gi, '<$1blockquote>');

  const chapters = body
    .split(/(?=<section\b)/i)
    .filter((s) => strip(s) || /<image/i.test(s))
    .flatMap((s) => splitBig(toHtml(s)))
    .map((html, i) => ({ title: firstHeading(html) || `Section ${i + 1}`, html: () => html }));

  if (!chapters.length) throw fail(422, 'No readable text in this FB2 file');

  const coverTag = tagsOf((/<coverpage>([\s\S]*?)<\/coverpage>/i.exec(info) || [])[1] || '', 'image')[0];
  const coverId = coverTag && (coverTag['l:href'] || coverTag['xlink:href'] || '').replace('#', '');
  const bin = binaries.get(coverId);

  return {
    type: 'fb2',
    chapters,
    binaries,
    issues: /<\/FictionBook>/i.test(xml) ? [] : ['File is truncated'],
    meta: {
      title: textOf(info, 'book-title')[0],
      author,
      description: textOf(info, 'annotation')[0],
      language: textOf(info, 'lang')[0],
      tags: textOf(info, 'genre').join(','),
      series: seq && seq.name,
      series_index: seq ? Number(seq.number) || null : null,
    },
    cover: bin ? { buffer: Buffer.from(bin.data, 'base64'), ext: bin.mime.split('/')[1] || 'jpg' } : null,
  };
}

const HEADING =
  /^\s{0,8}(?:(?:chapter|part|book|volume|prologue|epilogue|interlude)\b.{0,80}|第\s*[0-9零一二三四五六七八九十百千两]+\s*[章节回号話话].{0,60})$/i;

function readHead(file) {
  const fd = fs.openSync(file, 'r');
  try {
    return readAt(fd, 0, Math.min(fs.fstatSync(fd).size, MAX_TEXT));
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * One decoded string is kept; chapters are [start, end] offsets into it.
 * HTML is built lazily from slices, so a 40MB novel is not held three times.
 */
function parseTxt(file) {
  const text = decodeText(readHead(file)).replace(/\0/g, '').replace(/\r\n?/g, '\n');

  const parts = [];
  let start = 0;
  let title = '';
  let size = 0;

  const push = (end) => {
    if (end > start && text.slice(start, end).trim()) parts.push({ title, start, end });
  };

  let i = 0;
  while (i <= text.length) {
    const nl = text.indexOf('\n', i);
    const end = nl < 0 ? text.length : nl;
    const line = text.slice(i, end);
    const heading = line.length < 100 && HEADING.test(line);

    if (heading || (size > 20000 && !line.trim()) || size > 60000) {
      push(i);
      title = heading ? line.trim() : '';
      start = heading ? (nl < 0 ? text.length : end + 1) : i;
      size = 0;
      if (heading) {
        if (nl < 0) break;
        i = end + 1;
        continue;
      }
    }
    size += line.length + 1;
    if (nl < 0) break;
    i = end + 1;
  }
  push(text.length);

  if (!parts.length) throw fail(422, 'This text file is empty');

  // Blank lines separate paragraphs; files without them use one paragraph per line.
  // Sampled so we never build a huge match array.
  const sample = text.slice(0, 200000);
  const blankStyle = (sample.match(/\n[ \t]*\n/g) || []).length > sample.length / 3000;
  const splitter = blankStyle ? /\n\s*\n/ : /\n/;

  const chapters = parts.map((p, i) => ({
    title: p.title || `Part ${i + 1}`,
    html: () => {
      const paras = text.slice(p.start, p.end).split(splitter).filter((x) => x.trim());
      return (p.title ? `<h2>${esc(p.title)}</h2>` : '') + paras.map((x) => `<p>${esc(x.trim())}</p>`).join('');
    },
  }));

  return { type: 'txt', chapters, meta: {}, issues: [], cover: null };
}

function parseHtml(file) {
  const raw = decodeText(readHead(file));
  const chapters = raw
    .split(/(?=<h[12]\b)/i)
    .flatMap((s) => splitBig(s))
    .filter((s, i) => i === 0 || strip(s))
    .map((html, i) => ({ title: firstHeading(html) || `Part ${i + 1}`, html: () => html }));
  return { type: 'html', chapters, meta: { title: textOf(raw, 'title')[0] }, issues: [], cover: null };
}

/* ------------------------------------------------------------------ *
 * MOBI / AZW (built-in fallback; Calibre is preferred when installed)
 * ------------------------------------------------------------------ */
function palmDoc(src) {
  const out = [];
  for (let i = 0; i < src.length; ) {
    const c = src[i++];
    if (c >= 1 && c <= 8) for (let k = 0; k < c && i < src.length; k++) out.push(src[i++]);
    else if (c < 0x80) out.push(c);
    else if (c >= 0xc0) out.push(32, c ^ 0x80);
    else if (i < src.length) {
      const pair = (c << 8) | src[i++];
      const dist = (pair >> 3) & 0x7ff;
      const len = (pair & 7) + 3;
      if (dist && dist <= out.length) for (let k = 0; k < len; k++) out.push(out[out.length - dist]);
    }
  }
  return Buffer.from(out);
}

function trimRecord(rec, flags) {
  let end = rec.length;
  for (let f = flags >> 1; f; f >>= 1) {
    if (!(f & 1)) continue;
    let size = 0;
    for (let i = Math.max(end - 4, 0); i < end; i++) {
      if (rec[i] & 0x80) size = 0;
      size = (size << 7) | (rec[i] & 0x7f);
    }
    end = Math.max(end - size, 0);
  }
  if (flags & 1 && end) end -= (rec[end - 1] & 3) + 1;
  return rec.subarray(0, Math.max(end, 0));
}

function parseMobi(file) {
  const buf = fs.readFileSync(file);
  if (buf.length < 100) throw fail(422, 'This MOBI file is too damaged to open');

  const count = buf.readUInt16BE(76);
  const offsets = [];
  for (let i = 0; i < count && 82 + i * 8 <= buf.length; i++) offsets.push(buf.readUInt32BE(78 + i * 8));
  const record = (i) => buf.subarray(offsets[i] ?? buf.length, offsets[i + 1] ?? buf.length);

  const r0 = record(0);
  if (r0.length < 16) throw fail(422, 'This MOBI file is too damaged to open');
  const compression = r0.readUInt16BE(0);
  const textCount = r0.readUInt16BE(8);
  if (r0.readUInt16BE(12)) throw fail(422, 'This book is DRM protected and cannot be opened');
  if (compression !== 1 && compression !== 2) throw fail(422, 'This MOBI uses a compression that needs Calibre to be installed');

  const isMobi = r0.length >= 132 && r0.toString('latin1', 16, 20) === 'MOBI';
  const headerLen = isMobi ? r0.readUInt32BE(20) : 0;
  const encoding = isMobi && r0.readUInt32BE(28) === 65001 ? 'utf-8' : 'windows-1252';
  const flags = headerLen >= 0xe4 && r0.length >= 244 ? r0.readUInt16BE(242) : 0;
  const firstImage = isMobi ? r0.readUInt32BE(108) : 0;

  const chunks = [];
  for (let i = 1; i <= textCount && i < offsets.length; i++) {
    const rec = trimRecord(record(i), flags);
    chunks.push(compression === 2 ? palmDoc(rec) : rec);
  }
  const html = new TextDecoder(encoding).decode(Buffer.concat(chunks)).replace(/\0/g, '');

  const exth = {};
  const start = 16 + headerLen;
  if (isMobi && r0.readUInt32BE(128) & 0x40 && r0.toString('latin1', start, start + 4) === 'EXTH') {
    let p = start + 12;
    for (let n = r0.readUInt32BE(start + 8); n > 0 && p + 8 <= r0.length; n--) {
      const len = r0.readUInt32BE(p + 4);
      if (len < 8) break;
      exth[r0.readUInt32BE(p)] = r0.subarray(p + 8, p + len);
      p += len;
    }
  }
  const str = (k) => (exth[k] ? new TextDecoder(encoding).decode(exth[k]) : '');
  const image = (n) => {
    const data = record(firstImage + n - 1);
    const ext = data[0] === 0xff ? 'jpg' : data[0] === 0x89 ? 'png' : data[0] === 0x47 ? 'gif' : null;
    return ext && firstImage ? { data, ext } : null;
  };

  const chapters = html
    .split(/<mbp:pagebreak\b[^<>]*>/i)
    .filter((s) => strip(s) || /<img/i.test(s))
    .flatMap((s) => splitBig(s))
    .map((s, i) => ({ title: firstHeading(s) || `Section ${i + 1}`, html: () => s }));
  if (!chapters.length) throw fail(422, 'No readable text. Install Calibre for better MOBI support');

  const cover = exth[201] && exth[201].length >= 4 ? image(exth[201].readUInt32BE(0) + 1) : null;
  return {
    type: 'mobi',
    chapters,
    image,
    issues: [],
    meta: { title: str(503), author: str(100), description: strip(str(103)), tags: str(105), language: str(524) },
    cover: cover ? { buffer: cover.data, ext: cover.ext } : null,
  };
}

/* ------------------------------------------------------------------ *
 * Comics
 * ------------------------------------------------------------------ */
const pageDir = (id) => path.join(config.paths.cache, 'pages', String(id));

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) return walk(p);
    return d.isFile() ? [p] : []; // symlinks are ignored
  });
}

const extracting = new Map();

async function extractArchive(id, file) {
  const dir = pageDir(id);
  const done = path.join(dir, '.done');
  if (fs.existsSync(done)) return dir;

  if (!extracting.has(id)) {
    extracting.set(
      id,
      (async () => {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.mkdirSync(dir, { recursive: true });
        let r = await run('bsdtar', ['-xf', file, '-C', dir], 300000);
        if (!r.ok) r = await run('7z', ['x', '-y', `-o${dir}`, file], 300000);
        // A damaged archive may fail yet still give most pages
        if (!walk(dir).some((p) => IMG_RE.test(p))) {
          throw fail(422, 'Could not extract this comic (install libarchive-tools and 7zip)');
        }
        fs.writeFileSync(done, '');
      })().finally(() => extracting.delete(id))
    );
  }
  await extracting.get(id);
  return dir;
}

async function comicPages(row, file) {
  if (readHead4(file).startsWith('PK')) {
    const zip = openZip(file);
    const names = zip.names.filter((n) => IMG_RE.test(n) && !isJunk(n)).sort(natural);
    return names.map((n) => ({
      name: n,
      load: () => ({ buffer: zip.read(n), mime: mimeOf(n) }),
      head: (bytes) => zip.read(n, { maxBytes: bytes }),
    }));
  }
  const dir = await extractArchive(row.id, file);
  return walk(dir)
    .map((p) => path.relative(dir, p))
    .filter((n) => IMG_RE.test(n) && !isJunk(n))
    .sort(natural)
    .map((n) => ({
      name: n,
      load: () => ({ file: path.join(dir, n), mime: mimeOf(n) }),
      head: (bytes) => readHeadBytes(path.join(dir, n), bytes),
    }));
}

function readHead4(file) {
  const fd = fs.openSync(file, 'r');
  try {
    return readAt(fd, 0, 4).toString('latin1');
  } finally {
    fs.closeSync(fd);
  }
}

/* ------------------------------------------------------------------ *
 * Type detection (by content first, extension second)
 * ------------------------------------------------------------------ */
const SUPPORTED = ['epub', 'pdf', 'mobi', 'azw', 'azw3', 'fb2', 'txt', 'html', 'htm', 'cbz', 'cbr', 'cb7', 'cbt'];

function detect(file, originalName) {
  let ext = extOf(originalName);
  if (/\.fb2\.zip$/i.test(originalName)) ext = 'fb2';

  const fd = fs.openSync(file, 'r');
  let head;
  try {
    head = readAt(fd, 0, 4096);
  } finally {
    fs.closeSync(fd);
  }
  const s = head.toString('latin1');
  const comic = (f) => (['cbz', 'cbr', 'cb7', 'cbt'].includes(ext) ? ext : f);

  if (s.slice(0, 1024).includes('%PDF-')) return 'pdf';
  if (s.startsWith('Rar!')) return comic('cbr');
  if (s.startsWith('7z\xbc\xaf')) return comic('cb7');
  if (s.slice(257, 262) === 'ustar') return 'cbt';
  if (s.slice(60, 68) === 'BOOKMOBI' || s.slice(60, 68) === 'TEXtREAd') return ['azw', 'azw3'].includes(ext) ? ext : 'mobi';
  if (s.startsWith('PK')) {
    const { names } = openZip(file);
    if (names.some((n) => n === 'META-INF/container.xml' || /\.opf$/i.test(n)) || ext === 'epub') return 'epub';
    if (names.some((n) => /\.fb2$/i.test(n))) return 'fb2';
    if (names.some((n) => IMG_RE.test(n))) return 'cbz';
  }
  if (s.includes('<FictionBook')) return 'fb2';
  if (['txt', 'html', 'htm', 'fb2'].includes(ext)) return ext === 'htm' ? 'html' : ext;
  if (SUPPORTED.includes(ext) && head.length) return ext; // damaged header: let the parser try
  throw fail(415, 'Unsupported or unrecognised file type');
}

/* ------------------------------------------------------------------ *
 * Common loader (parsed books are cached)
 * ------------------------------------------------------------------ */
const COMICS = ['cbz', 'cbr', 'cb7', 'cbt'];
const parsed = new Map();
const typeOf = (row, file) => (file.endsWith('.epub') ? 'epub' : file.endsWith('.pdf') ? 'pdf' : row.format);

function load(row, file) {
  const type = typeOf(row, file);
  const st = fs.statSync(file);
  const key = `${type}:${file}:${st.size}:${st.mtimeMs}`;
  if (parsed.has(key)) return parsed.get(key);

  const parser = { epub: parseEpub, fb2: parseFb2, txt: parseTxt, html: parseHtml, mobi: parseMobi, azw: parseMobi, azw3: parseMobi }[type];
  if (!parser) throw fail(415, 'Unsupported format');
  const book = parser(file);

  // Two entries only: a parsed TXT can hold a 40MB string.
  while (parsed.size >= 2) parsed.delete(parsed.keys().next().value);
  parsed.set(key, book);
  return book;
}

/* ------------------------------------------------------------------ *
 * API used by routes.js
 * ------------------------------------------------------------------ */
async function getManifest(row, file) {
  const type = typeOf(row, file);
  if (type === 'pdf') return { reader: 'pdf', title: row.title, pageCount: row.page_count };

  if (COMICS.includes(type)) {
    const pages = await comicPages(row, file);
    return {
      reader: 'comic',
      title: row.title,
      pageCount: pages.length,
      pageSizes: storedSizes(row, pages.length), // null = client falls back to 2:3
    };
  }

  const book = load(row, file);
  return {
    reader: type === 'epub' ? 'epub' : 'html',
    fallback: type === 'epub' ? 'html' : null,
    title: row.title,
    chapters: book.chapters.map((c, index) => ({ index, title: c.title })),
  };
}

async function getChapter(row, file, n) {
  if (typeOf(row, file) === 'pdf' || COMICS.includes(row.format)) return null;
  const book = load(row, file);
  const ch = book.chapters[n];
  if (!ch) return null;

  const res = (p) => `/api/books/${row.id}/res/${p.split('/').map(encodeURIComponent).join('/')}`;
  let html;
  try {
    html = sanitize(ch.html(), {
      src: (h) => {
        if (!h) return null;
        if (/^data:image\/(png|jpe?g|gif|webp);/i.test(h)) return h;
        if (h.startsWith('fb2:')) return res(`fb2/${h.slice(4)}`);
        if (h.startsWith('mobi:')) return res(`mobi/${parseInt(h.slice(5), 10)}`);
        if (/^[a-z]+:/i.test(h) || book.type !== 'epub') return null;
        return res(resolveHref(ch.path, h));
      },
      link: (h) => {
        if (book.type !== 'epub' || /^[a-z]+:/i.test(h)) return null;
        const [p, anchor = ''] = h.split('#');
        const target = p ? resolveHref(ch.path, p).toLowerCase() : ch.path.toLowerCase();
        const index = book.chapters.findIndex((c) => c.path.toLowerCase() === target);
        return index < 0 ? null : { index, anchor: anchor && `bk-${anchor}` };
      },
    });
  } catch (e) {
    console.error('[chapter]', row.id, n, e);
    html = '<p><em>This chapter could not be displayed.</em></p>';
  }
  return { index: n, title: ch.title, html, total: book.chapters.length };
}

async function getPage(row, file, n) {
  if (!COMICS.includes(row.format)) return null;
  const page = (await comicPages(row, file))[n];
  if (!page) return null;
  const r = page.load();
  return r && (r.buffer || r.file) ? r : null;
}

async function getResource(row, file, rel) {
  if (typeOf(row, file) === 'pdf' || COMICS.includes(row.format)) return null;
  const book = load(row, file);

  if (book.type === 'fb2') {
    const b = book.binaries.get(rel.replace(/^fb2\//, ''));
    return b ? { buffer: Buffer.from(b.data, 'base64'), mime: b.mime } : null;
  }
  if (book.type === 'mobi') {
    const img = book.image(parseInt(rel.replace(/^mobi\//, ''), 10));
    return img ? { buffer: img.data, mime: mimeOf(`x.${img.ext}`) } : null;
  }
  if (book.type !== 'epub') return null;
  const buffer = book.zip.read(rel);
  return buffer ? { buffer, mime: mimeOf(rel) } : null;
}

/* ------------------------------------------------------------------ *
 * Import processing (used by library.js)
 * Returns { meta, cover, pageCount, pageSizes, text, issues, repaired }
 * ------------------------------------------------------------------ */
async function processPdf(file, workBase) {
  const out = { meta: {}, cover: null, pageCount: null, pageSizes: null, text: '', issues: [], repaired: null };
  let source = file;

  const check = await run('qpdf', ['--check', file]);
  if (!check.ok && !check.missing) {
    const fixed = `${workBase}.pdf`;
    const r = await run('qpdf', [file, fixed]);
    if ((r.ok || r.code === 3) && fs.existsSync(fixed)) {
      source = out.repaired = fixed;
      out.issues.push('Damaged PDF structure was repaired');
    }
  }

  const info = await run('pdfinfo', ['-enc', 'UTF-8', source]);
  const field = (k) => ((new RegExp(`^${k}:[ \\t]*(.+)$`, 'm').exec(info.stdout) || [])[1] || '').trim();
  out.meta = { title: field('Title'), author: field('Author') };
  out.pageCount = parseInt(field('Pages'), 10) || null;
  out.text = (await run('pdftotext', ['-l', '300', '-enc', 'UTF-8', source, '-'])).stdout.slice(0, MAX_INDEX);

  const cover = `${workBase}-cover`;
  await run('pdftoppm', ['-jpeg', '-singlefile', '-f', '1', '-scale-to', '600', source, cover]);
  if (fs.existsSync(`${cover}.jpg`)) {
    out.cover = { buffer: fs.readFileSync(`${cover}.jpg`), ext: 'jpg' };
    fs.rmSync(`${cover}.jpg`, { force: true });
  }
  return out;
}

/** ComicInfo.xml is the standard ComicRack sidecar used by most comic archives. */
async function comicInfo(row, file) {
  const isInfo = (n) => /(^|\/)ComicInfo\.xml$/i.test(n);
  let buf = null;
  if (readHead4(file).startsWith('PK')) {
    const zip = openZip(file);
    const name = zip.names.find(isInfo);
    if (name) buf = zip.read(name);
  } else {
    const dir = await extractArchive(row.id, file);
    const found = walk(dir).find((p) => isInfo(path.relative(dir, p).replace(/\\/g, '/')));
    if (found) buf = fs.readFileSync(found);
  }
  if (!buf) return {};

  const xml = decodeText(buf);
  const get = (k) => textOf(xml, k)[0] || '';
  const num = (v) => (v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
  const volume = num(get('Volume'));
  return {
    title: get('Title'),
    series: get('Series'),
    // Volume is sometimes a year, so fall back to Number in that case
    series_index: volume !== null && volume < 1900 ? volume : num(get('Number')),
    author: get('Writer'),
    description: get('Summary'),
    language: get('LanguageISO'),
    tags: get('Genre'),
  };
}

async function processBook(row, file) {
  const workBase = path.join(config.paths.cache, 'repaired', String(row.id));
  fs.mkdirSync(path.dirname(workBase), { recursive: true });
  clearCache(row.id);

  if (row.format === 'pdf') return processPdf(file, workBase);

  if (COMICS.includes(row.format)) {
    const pages = await comicPages(row, file);
    if (!pages.length) throw fail(422, 'No images found in this comic');
    const first = pages[0].load();
    const pageSizes = await collectPageSizes(pages);
    return {
      meta: await comicInfo(row, file),
      cover: { buffer: first.buffer || fs.readFileSync(first.file), ext: extOf(pages[0].name) },
      pageCount: pages.length,
      pageSizes,
      text: '',
      issues: [],
      repaired: null,
    };
  }

  let repaired = null;
  const issues = [];
  let source = file;

  if (['mobi', 'azw', 'azw3'].includes(row.format) && config.enableCalibre) {
    // Calibre decides the input type from the extension
    const input = `${workBase}-in.${row.format}`;
    const output = `${workBase}.epub`;
    fs.copyFileSync(file, input);
    const r = await run('ebook-convert', [input, output], 600000);
    fs.rmSync(input, { force: true });
    if (r.ok && fs.existsSync(output)) {
      source = repaired = output;
      issues.push('Converted to EPUB with Calibre');
    }
  }

  const book = load(row, source);
  issues.push(...book.issues);

  if (row.format === 'epub' && book.issues.length) {
    const output = `${workBase}.epub`;
    rebuildEpub(book, output);
    repaired = output;
  }

  let text = '';
  for (const c of book.chapters) {
    if (text.length >= MAX_INDEX) break;
    try {
      text += strip(c.html()) + ' ';
    } catch (_) {
      issues.push(`Could not read: ${c.title}`);
    }
  }

  return {
    meta: book.meta,
    cover: book.cover,
    pageCount: book.chapters.length,
    pageSizes: null,
    text: text.slice(0, MAX_INDEX),
    issues,
    repaired,
  };
}

function clearCache(id) {
  if (config) fs.rmSync(pageDir(id), { recursive: true, force: true });
  parsed.clear();
  zipCache.clear();
}

module.exports = { init, detect, processBook, clearCache, getManifest, getChapter, getPage, getResource, SUPPORTED };