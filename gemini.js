'use strict';

/* ================================================================
 * gemini.js — metadata identification. Saves nothing, ever.
 *
 * The key travels in the x-goog-api-key header, never in the URL,
 * so it cannot leak into access logs. It is never logged either.
 *
 * Grounding trade-off: Google Search grounding usually cannot be
 * combined with a strict responseSchema. With GEMINI_GROUNDING=false
 * we get schema-enforced JSON; with true we drop the schema, demand
 * JSON in the prompt, then extract and validate it ourselves.
 * ================================================================ */

const ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models';

let cfg = {
  apiKey: '',
  model: 'gemini-2.5-flash',
  grounding: false,
  timeoutMs: 60000,
  batchSize: 60,
};

function init(config) {
  const g = (config && config.gemini) || {};
  cfg = {
    apiKey: String(g.apiKey || ''),
    model: String(g.model || cfg.model),
    grounding: !!g.grounding,
    timeoutMs: Number(g.timeoutMs) > 0 ? Number(g.timeoutMs) : 60000,
    batchSize: Number(g.batchSize) > 0 ? Number(g.batchSize) : 60,
  };
}

const isConfigured = () => !!cfg.apiKey;

function fail(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

/* ---------------------------------------------------------------- *
 * Sanitising (same limits as the edit route)
 * ---------------------------------------------------------------- */
const LIMITS = { title: 500, name: 500, author: 500, series: 500, description: 20000, language: 20 };

const txt = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

function numOf(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function tagsOf(v) {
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
  return out.slice(0, 30);
}

/* ---------------------------------------------------------------- *
 * Volume titles
 *
 * A volume row must never be just the series name. These helpers are
 * the safety net: they run regardless of what the model returned.
 * ---------------------------------------------------------------- */
const titleKey = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

// Already carries a volume/chapter marker at the end?
const VOL_TAIL =
  /(?:\bv(?:ol\.?\s*)?0*\d+(?:\.\d+)?|\bch(?:apter)?\.?\s*0*\d+(?:\.\d+)?|#\s*0*\d+(?:\.\d+)?|\s0*\d+(?:\.\d+)?)$/i;

function withVolume(base, index) {
  const n = Number.isInteger(index) ? String(index).padStart(2, '0') : String(index);
  return `${base} v${n}`.slice(0, LIMITS.title);
}

/**
 * Make every row distinct and volume-aware:
 *   "So I'm a Spider, So What?" + index 3 -> "So I'm a Spider, So What? v03"
 * Rows that already end in a volume marker are left alone, unless they duplicate
 * an earlier row or are exactly the series name.
 */
function ensureVolumeTitles(rows, seriesName) {
  const seriesKey = titleKey(seriesName);
  const seen = new Set();
  for (const row of rows) {
    const base = (row.title || '').trim() || seriesName || '';
    const i = row.index;
    if (i === null || !Number.isFinite(i)) {
      row.title = base.slice(0, LIMITS.title);
      seen.add(titleKey(base));
      continue;
    }
    const k = titleKey(base);
    const needs = !VOL_TAIL.test(base) || seen.has(k) || k === seriesKey;
    row.title = needs ? withVolume(base, i) : base.slice(0, LIMITS.title);
    seen.add(k);
  }
  return rows;
}

/* ---------------------------------------------------------------- *
 * Response schemas (OpenAPI subset accepted by generateContent).
 * The descriptions are part of the prompt — they steer the model hard.
 * ---------------------------------------------------------------- */
const S = { type: 'string' };
const N = { type: 'number', nullable: true };

const SERIES_FIELDS = {
  name: { type: 'string', description: 'Franchise / series title, WITHOUT any volume or chapter number.' },
  author: { type: 'string', description: 'Author or writer. Empty string if unsure.' },
  description: { type: 'string', description: '1-3 plain sentences, no spoilers. Empty string if unsure.' },
  language: { type: 'string', description: 'Short code such as en, ja, ko, zh.' },
  tags: { type: 'array', items: S, description: '3-8 short genre or topic tags.' },
};

const BOOK_ROW = {
  type: 'object',
  properties: {
    id: { type: 'integer', description: 'The exact id from the input list. Never invent ids.' },
    title: {
      type: 'string',
      description:
        'Title of THIS SPECIFIC volume, not the series name. It MUST be different for every row. ' +
        'When the volume has a number, end the title with " vNN" (two digits), e.g. "Example Saga v03".',
    },
    index: { type: 'number', nullable: true, description: 'Volume or chapter number, or null when there is none.' },
  },
  required: ['id', 'title'],
};

const BOOK_SCHEMA = {
  type: 'object',
  properties: {
    title: {
      type: 'string',
      description: 'Title of this specific item. Include the volume number as " vNN" when it has one.',
    },
    author: S,
    series: { type: 'string', description: 'Franchise / series title without the volume number.' },
    seriesIndex: N,
    description: S,
    language: S,
    tags: { type: 'array', items: S },
  },
  required: ['title'],
};

const SERIES_SCHEMA_FIRST = {
  type: 'object',
  properties: { ...SERIES_FIELDS, books: { type: 'array', items: BOOK_ROW } },
  required: ['books'],
};

const SERIES_SCHEMA_NEXT = {
  type: 'object',
  properties: { books: { type: 'array', items: BOOK_ROW } },
  required: ['books'],
};

/* ---------------------------------------------------------------- *
 * Prompt
 * ---------------------------------------------------------------- */
const INTRO = [
  'You identify books, light novels, web novels and comics from messy upload file names.',
  'Reply with JSON only, matching the requested shape. No prose, no markdown fences.',
  'Rules:',
  '- Use the official English title when one exists, otherwise a clean romanised title.',
  '- "series" / "name" is the franchise or series title WITHOUT any volume or chapter number.',
  '- "title" is the title of ONE SPECIFIC volume. Every volume must get a DIFFERENT title.',
  '- When a volume has a number, end its title with " vNN" (two digits): "Example Saga v01", "Example Saga v02".',
  '- NEVER return the bare series name as a volume title, and never repeat the same title across volumes.',
  '- Keep an official volume subtitle only if one really exists, and still keep the volume number visible.',
  '- "seriesIndex" / "index" is the volume or chapter number, or null when there is none.',
  '- "language" is a short code such as en, ja, ko, zh.',
  '- "tags" are 3-8 short genre or topic tags.',
  '- "description" is 1-3 plain sentences, no spoilers, no marketing text.',
  '- If you are not confident about a field, return an empty string (or null for numbers).',
  '- NEVER guess an author, a series or a number. Empty is better than wrong.',
  '- Ignore release-group tags, site names, years, hashes and id numbers in file names.',
].join('\n');

const EXAMPLE = [
  'Example of a correct books array for a series called "Example Saga":',
  '{"name":"Example Saga","books":[',
  '{"id":11,"title":"Example Saga v01","index":1},',
  '{"id":12,"title":"Example Saga v02","index":2},',
  '{"id":13,"title":"Example Saga v03","index":3}]}',
].join('\n');

function bookPrompt({ name, type, current }) {
  return [
    INTRO,
    '',
    `Item type: ${type}`,
    `Name to identify: ${JSON.stringify(name)}`,
    `Current metadata (may be wrong or empty): ${JSON.stringify(current || {})}`,
    '',
    'Return the corrected metadata for this single item.',
    'If it is one volume of a series, "title" must include that volume number.',
  ].join('\n');
}

function seriesPrompt({ name, type, batch, series, first }) {
  const lines = [INTRO, '', `Item type: ${type}`, `Series name to identify: ${JSON.stringify(name)}`];
  if (first) {
    lines.push('Return the series-level fields (name, author, description, tags, language) AND one row per item below.');
  } else {
    lines.push(
      `The series-level fields are already decided. Use them as context and keep the naming style identical: ${JSON.stringify(series)}`,
      'Return ONLY the books array, one row per item below.'
    );
  }
  lines.push(
    '',
    EXAMPLE,
    '',
    'Items (id, cleaned file name, current title, current index):',
    JSON.stringify(batch.map((b) => ({ id: b.id, file: b.fileName, title: b.currentTitle, index: b.currentIndex }))),
    '',
    'Every row must reuse an id from that list exactly. Omit items you cannot identify.',
    'Use the volume number visible in the file name or current title when the item has one.',
  );
  return lines.join('\n');
}

/* ---------------------------------------------------------------- *
 * Transport
 * ---------------------------------------------------------------- */
function parseJson(text) {
  const attempt = (s) => {
    try {
      const v = JSON.parse(s);
      return v && typeof v === 'object' ? v : null;
    } catch (_) {
      return null;
    }
  };
  let out = attempt(text);
  if (out) return out;

  const fenced = text.replace(/```(?:json)?/gi, '').trim();
  out = attempt(fenced);
  if (out) return out;

  const a = fenced.indexOf('{');
  const b = fenced.lastIndexOf('}');
  if (a >= 0 && b > a) out = attempt(fenced.slice(a, b + 1));
  if (out) return out;

  throw fail(502, 'Gemini reply was not JSON');
}

async function call(prompt, schema) {
  if (!cfg.apiKey) throw fail(503, 'Gemini is not configured');

  const url = `${ENDPOINT}/${encodeURIComponent(cfg.model)}:generateContent`;
  const generationConfig = { temperature: 0.2, responseMimeType: 'application/json' };
  if (schema && !cfg.grounding) generationConfig.responseSchema = schema;

  const payload = { contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig };
  if (cfg.grounding) payload.tools = [{ google_search: {} }];

  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.apiKey },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
  } catch (e) {
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) throw fail(504, 'Gemini took too long');
    throw fail(502, 'Could not reach Gemini');
  }

  if (res.status === 400 || res.status === 401 || res.status === 403) throw fail(502, 'Gemini key invalid');
  if (res.status === 404) throw fail(502, 'Gemini model not found — check GEMINI_MODEL');
  if (res.status === 429) throw fail(429, 'Gemini quota exceeded');
  if (!res.ok) throw fail(502, `Gemini request failed (${res.status})`);

  let data;
  try {
    data = await res.json();
  } catch (_) {
    throw fail(502, 'Gemini sent an unreadable reply');
  }

  const parts = (data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
  const text = parts.map((p) => p.text || '').join('').trim();
  if (!text) {
    const why =
      (data && data.promptFeedback && data.promptFeedback.blockReason) ||
      (data && data.candidates && data.candidates[0] && data.candidates[0].finishReason);
    throw fail(502, why ? `Gemini returned nothing (${why})` : 'Gemini returned nothing');
  }
  return parseJson(text);
}

/* ---------------------------------------------------------------- *
 * Public API
 * ---------------------------------------------------------------- */

/** One book. Returns suggested fields only; nothing is stored. */
async function identifyBook({ name, type, current }) {
  const raw = await call(bookPrompt({ name, type, current }), BOOK_SCHEMA);
  const out = {
    title: txt(raw.title, LIMITS.title),
    author: txt(raw.author, LIMITS.author),
    series: txt(raw.series, LIMITS.series),
    seriesIndex: numOf(raw.seriesIndex),
    description: txt(raw.description, LIMITS.description),
    language: txt(raw.language, LIMITS.language),
    tags: tagsOf(raw.tags),
  };
  if (out.seriesIndex !== null) {
    const base = out.title || out.series;
    if (base && !VOL_TAIL.test(base)) out.title = withVolume(base, out.seriesIndex);
  }
  return out;
}

/**
 * A whole series, in sequential batches.
 * Series-level fields come from the FIRST batch only; later batches get
 * them as context so naming stays consistent.
 * books: [{ id, fileName, currentTitle, currentIndex }]
 * returns { series: {...}, rows: [{ id, title, index }] }
 */
async function identifySeries({ name, type, books }) {
  const list = (Array.isArray(books) ? books : []).filter((b) => b && Number.isInteger(b.id));
  if (!list.length) throw fail(400, 'This series has no books to identify');

  const size = Math.max(5, Math.min(cfg.batchSize, 100));
  const byId = new Map();
  // The index we already parsed from the file name is a safe fallback.
  const known = new Map(list.map((b) => [b.id, numOf(b.currentIndex)]));
  let series = null;

  for (let i = 0; i < list.length; i += size) {
    const batch = list.slice(i, i + size);
    const first = i === 0;
    const raw = await call(
      seriesPrompt({ name, type, batch, series, first }),
      first ? SERIES_SCHEMA_FIRST : SERIES_SCHEMA_NEXT
    );

    if (first) {
      series = {
        name: txt(raw.name, LIMITS.name) || txt(name, LIMITS.name),
        author: txt(raw.author, LIMITS.author),
        description: txt(raw.description, LIMITS.description),
        language: txt(raw.language, LIMITS.language),
        tags: tagsOf(raw.tags),
      };
    }

    const sent = new Set(batch.map((b) => b.id));
    for (const r of Array.isArray(raw.books) ? raw.books : []) {
      const id = Number(r && r.id);
      if (!Number.isInteger(id) || !sent.has(id) || byId.has(id)) continue; // unknown / duplicate
      const title = txt(r.title, LIMITS.title);
      let index = numOf(r.index);
      if (index === null) index = known.has(id) ? known.get(id) : null;
      if (!title && index === null) continue;
      byId.set(id, { id, title, index });
    }
  }

  const rows = ensureVolumeTitles([...byId.values()], series ? series.name : txt(name, LIMITS.name));
  return { series, rows };
}

module.exports = { init, isConfigured, identifyBook, identifySeries };