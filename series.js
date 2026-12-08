'use strict';

const path = require('path');

const GENERIC = /^(manga|manhwa|manhua|ln|light[ _-]?novels?|novels?|web[ _-]?novels?|comics?|books?)$/i;

/** Normalised key used to decide "same series". */
const nameKey = (s) =>
  String(s || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/['\u2019]/g, '')
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
    .trim();

function parseName(file) {
  const base = path
    .basename(String(file))
    .replace(/(\.fb2)?\.[^.]+$/i, '')
    .replace(/\[[^\]]*\]|\((?:digital|\d{4}|f|c2c)\)/gi, ' ')
    .replace(/_+/g, ' ')
    .trim();

  const m =
    /^(.*?)[\s,:-]*(?:\b(?:volume|vol|book|v)\.?\s*|#)(\d+(?:\.\d+)?)(?!\d)/i.exec(base) ||
    /^(.*?)[\s,:-]*第\s*(\d+)\s*[号卷]/.exec(base);

  if (!m) return { series: '', volume: null };
  return { series: m[1].trim(), volume: Number(m[2]) };
}

/** folder is relative, using "/". "X/Manga" becomes "X (Manga)". */
function folderName(folder) {
  const parts = folder.split('/').filter(Boolean);
  const last = parts.pop() || '';
  return GENERIC.test(last) && parts.length ? `${parts.pop()} (${last})` : last;
}

/** Clean a relative folder path. Never used to create folders on disk. */
const cleanFolder = (p) =>
  String(p || '')
    .replace(/\\/g, '/')
    .split('/')
    .filter((x) => x && x !== '.' && x !== '..')
    .join('/')
    .slice(0, 500);

/* ------------------------------------------------------------------ *
 * cleanFileName — for the Gemini prompt only.
 * Removes upload noise so the model sees the actual title.
 *   233_okins_so_im_a_spider_so_what_1_2392342.cbz
 *   -> "okins so im a spider so what 1"
 * Never used for storage paths or for the displayed title.
 * ------------------------------------------------------------------ */
const JUNK_PAREN =
  /^(?:\d{4}|\d{3,4}p|\d+x\d+|digital|scan(?:lation)?s?|c2c|f|v\d+|vol\.?\s*\d+|complete|end|ongoing|raw|repack|webrip|official|uncensored|color(?:ed)?|colour|hq|hd|f\d+|[a-z0-9._-]+\.(?:com|net|org|me|io))$/i;

function cleanFileName(name) {
  let s = path.basename(String(name || ''));

  // extension (also .fb2.zip)
  s = s.replace(/\.fb2\.zip$/i, '').replace(/\.[a-z0-9]{1,6}$/i, '');

  // bracket groups are always release noise
  s = s.replace(/\[[^\]]*\]/g, ' ').replace(/\{[^}]*\}/g, ' ').replace(/【[^】]*】/g, ' ');

  // parentheses: drop noise, keep real words
  s = s.replace(/\(([^)]*)\)/g, (_, inner) => {
    const t = inner.trim();
    if (!t || JUNK_PAREN.test(t) || GENERIC.test(t)) return ' ';
    return ` ${t} `;
  });

  s = s.replace(/_/g, ' ');

  // long hashes / uuids / site tags
  s = s.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, ' ');
  s = s.replace(/\b[0-9a-f]{16,}\b/gi, ' ');
  s = s.replace(/\b(?:www\.)[\w.-]+\.(?:com|net|org|me|io)\b/gi, ' ');

  // trailing / free-floating id runs (5+ digits, so years survive)
  s = s.replace(/\b\d{5,}\b/g, ' ');

  // leading index prefixes: "233 - ", "233 ", "001."
  s = s.replace(/^\s*\d{1,4}\s*[-–—.]\s*/, ' ');
  s = s.replace(/^\s*\d{1,4}\s+(?=\S{3})/, ' ');

  // punctuation -> spaces, collapse
  s = s
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return s.slice(0, 200);
}

module.exports = { nameKey, parseName, folderName, cleanFolder, cleanFileName };