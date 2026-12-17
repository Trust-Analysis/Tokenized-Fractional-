/**
 * CSV formula-injection protection (Issue #1204).
 *
 * Spreadsheet applications evaluate cells whose text starts with `=`, `+`,
 * `-`, `@`, tab or carriage return as formulas, even when the cell is quoted.
 * These helpers prefix such text cells with a single quote and then apply
 * RFC 4180 quoting so exported files cannot execute injected formulas.
 */

const FORMULA_PREFIX = /^[=+\-@\t\r]/;

/**
 * Prefix a text value with `'` when it could be interpreted as a formula.
 * Nullish values become an empty string. Numbers are not prefixed by callers
 * that pass them through `formatCsvCell`, so negative numbers stay numeric.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function neutralizeCsvFormula(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  return FORMULA_PREFIX.test(text) ? `'${text}` : text;
}

/**
 * Always-quote a text cell after neutralising formula prefixes.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function formatCsvTextCell(value) {
  const safe = neutralizeCsvFormula(value);
  return `"${safe.replace(/"/g, '""')}"`;
}

/**
 * Serialise a general cell: finite numbers are written as numbers, all other
 * values are neutralised and quoted only when they contain CSV syntax.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function formatCsvCell(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  const safe = neutralizeCsvFormula(value);
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}
