// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

/**
 * src/utils/outputEncoding.js: context-aware output encoding (issue #1256).
 *
 * Plain text is stored raw (validated, never pre-escaped). Encoding happens
 * once, at the point of output, for the context the text is written into:
 *
 *   JSON API responses  no encoding; JSON.stringify is the encoder
 *   HTML                encodeHtml()
 *   CSV / spreadsheets  encodeCsvField(): quoting plus formula-injection guard
 *   Handlebars emails   `{{value}}` already HTML-escapes; never use `{{{ }}}`
 *
 * decodeHtmlEntities() / backfillLegacyEscapes() undo the entities that
 * `validator.escape` used to add on input, for the one-off data migration in
 * scripts/backfill-unescape-plain-text.js.
 */

const HTML_ENCODE_MAP = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
  '`': '&#96;',
};

/** Encode text for an HTML text node or a quoted attribute value. */
export function encodeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[&<>"'`]/g, (ch) => HTML_ENCODE_MAP[ch]);
}

/**
 * Encode one CSV field (RFC 4180 quoting). Strings that a spreadsheet would
 * evaluate as a formula (leading = + - @ tab or CR) are prefixed with an
 * apostrophe (OWASP CSV-injection guidance). Numbers are emitted as-is so
 * negative values stay numeric.
 */
export function encodeCsvField(value) {
  if (value === null || value === undefined) return '""';
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  let s = String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

// Every entity `validator.escape` emits, plus the numeric spellings of the
// same characters.
const LEGACY_ENTITY_MAP = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#x27;': "'",
  '&#39;': "'",
  '&#x2F;': '/',
  '&#x2f;': '/',
  '&#47;': '/',
  '&#x5C;': '\\',
  '&#x5c;': '\\',
  '&#92;': '\\',
  '&#96;': '`',
  '&#x60;': '`',
};
const LEGACY_ENTITY_RE = /&(?:amp|lt|gt|quot|#x27|#39|#x2[Ff]|#47|#x5[Cc]|#92|#96|#x60);/g;

/** True when the string contains at least one entity `validator.escape` produces. */
export function hasLegacyEntities(value) {
  return typeof value === 'string' && new RegExp(LEGACY_ENTITY_RE.source).test(value);
}

/**
 * Decode the entities `validator.escape` produced. Each pass decodes one
 * level; passes repeat until the string stops changing (or maxPasses), which
 * repairs double encoding such as `Smith &amp;amp; Sons`.
 */
export function decodeHtmlEntities(value, { maxPasses = 10 } = {}) {
  if (typeof value !== 'string') return value;
  let current = value;
  for (let i = 0; i < maxPasses; i += 1) {
    const next = current.replace(LEGACY_ENTITY_RE, (m) => LEGACY_ENTITY_MAP[m]);
    if (next === current) break;
    current = next;
  }
  return current;
}

/**
 * Decide how to migrate one stored string. Strings containing a literal `<`
 * or `>` were routed through DOMPurify (rich text) and are HTML by design, so
 * they are left untouched; so are strings without legacy entities.
 */
export function backfillLegacyString(value, options) {
  if (typeof value !== 'string') return value;
  if (/[<>]/.test(value)) return value;
  if (!hasLegacyEntities(value)) return value;
  return decodeHtmlEntities(value, options);
}

/**
 * Walk a JSON-like structure and decode legacy escapes in plain-text strings.
 * Keys listed in `skipKeys` (rich-text fields) are never touched.
 * Returns { value, changes } where changes lists the JSON paths rewritten.
 */
export function backfillLegacyEscapes(input, { skipKeys = [], maxPasses } = {}) {
  const skip = new Set(skipKeys);
  const changes = [];

  const walk = (node, pathSoFar) => {
    if (typeof node === 'string') {
      const next = backfillLegacyString(node, { maxPasses });
      if (next !== node) changes.push({ path: pathSoFar, before: node, after: next });
      return next;
    }
    if (Array.isArray(node)) return node.map((item, i) => walk(item, `${pathSoFar}[${i}]`));
    if (node && typeof node === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(node)) {
        out[k] = skip.has(k) ? v : walk(v, pathSoFar ? `${pathSoFar}.${k}` : k);
      }
      return out;
    }
    return node;
  };

  return { value: walk(input, ''), changes };
}
