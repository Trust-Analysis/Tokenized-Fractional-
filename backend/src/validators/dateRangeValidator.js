// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

/**
 * src/validators/dateRangeValidator.js: validation for `from` / `to` query
 * ranges (issue #1258).
 *
 * `new Date('garbage')` is an Invalid Date that Knex happily binds, which
 * surfaces as a database error and an HTTP 500. These helpers validate the
 * raw query strings first and throw a QueryValidationError (status 400) that
 * routes turn into a clear client error.
 */

/** Default maximum span between `from` and `to`, in days. */
export const DEFAULT_MAX_RANGE_DAYS = 366;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * ISO-8601 calendar date, optionally followed by a time and a REQUIRED zone
 * designator (Z or ±hh:mm / ±hhmm). A time without a zone is ambiguous across
 * servers and is rejected. Linear, anchored, no nested quantifiers.
 */
const ISO_8601 = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2}))?$/;

/** Longest accepted timestamp string; anything longer is rejected unparsed. */
const MAX_TIMESTAMP_LENGTH = 40;

export class QueryValidationError extends Error {
  /**
   * @param {string} message - Safe to return to the client.
   * @param {{ field?: string, code?: string }} [details]
   */
  constructor(message, { field, code = 'invalid_query' } = {}) {
    super(message);
    this.name = 'QueryValidationError';
    this.status = 400;
    this.statusCode = 400;
    this.field = field;
    this.code = code;
  }
}

/** Resolve the configured maximum range in days (env override, else default). */
export function getMaxRangeDays(env = process.env) {
  const raw = Number.parseInt(env.TIME_WINDOW_MAX_RANGE_DAYS ?? '', 10);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_RANGE_DAYS;
}

/**
 * Parse a strict ISO-8601 timestamp.
 *
 * @param {unknown} value - Raw query value.
 * @param {string} field - Parameter name, used in error messages.
 * @returns {Date}
 * @throws {QueryValidationError}
 */
export function parseIsoTimestamp(value, field) {
  if (Array.isArray(value)) {
    throw new QueryValidationError(`"${field}" must be provided at most once`, { field, code: 'duplicate_parameter' });
  }
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_TIMESTAMP_LENGTH) {
    throw new QueryValidationError(
      `"${field}" must be an ISO-8601 timestamp such as 2026-01-31 or 2026-01-31T12:00:00Z`,
      { field, code: 'invalid_timestamp' },
    );
  }

  const m = ISO_8601.exec(value);
  if (!m) {
    throw new QueryValidationError(
      `"${field}" must be an ISO-8601 timestamp such as 2026-01-31 or 2026-01-31T12:00:00Z (a time needs a Z or ±hh:mm offset)`,
      { field, code: 'invalid_timestamp' },
    );
  }

  const [, y, mo, d, hh = '00', mi = '00', ss = '00', frac, zone] = m;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  const hour = Number(hh);
  const minute = Number(mi);
  const second = Number(ss);

  // Reject impossible calendar values that Date would silently roll over
  // (2026-02-30 -> 2026-03-02, 25:00 -> next day).
  const calendar = new Date(Date.UTC(year, month - 1, day));
  const validDate = calendar.getUTCFullYear() === year
    && calendar.getUTCMonth() === month - 1
    && calendar.getUTCDate() === day;
  const validTime = hour <= 23 && minute <= 59 && second <= 59;
  const validZone = !zone || zone === 'Z' || (() => {
    const digits = zone.replace(':', '');
    return Number(digits.slice(1, 3)) <= 23 && Number(digits.slice(3, 5)) <= 59;
  })();
  if (!validDate || !validTime || !validZone) {
    throw new QueryValidationError(`"${field}" is not a real calendar date/time`, { field, code: 'invalid_timestamp' });
  }

  // Rebuild a canonical string so parsing does not depend on engine quirks:
  // milliseconds only, and the offset always written as ±hh:mm.
  // Date-only values are interpreted as UTC midnight.
  const millis = frac ? `.${frac.slice(0, 3).padEnd(3, '0')}` : '';
  const offset = !zone || zone === 'Z' ? 'Z' : `${zone.slice(0, 3)}:${zone.replace(':', '').slice(3, 5)}`;
  const parsed = new Date(`${y}-${mo}-${d}T${hh}:${mi}:${ss}${millis}${offset}`);
  if (Number.isNaN(parsed.getTime())) {
    throw new QueryValidationError(`"${field}" could not be parsed`, { field, code: 'invalid_timestamp' });
  }
  return parsed;
}

/**
 * Validate an optional `from` / `to` pair.
 *
 * - Each supplied value must be a strict ISO-8601 timestamp.
 * - `from` must not be after `to`.
 * - When both are supplied, the span may not exceed `maxRangeDays`.
 *
 * @param {{ from?: unknown, to?: unknown }} params
 * @param {{ maxRangeDays?: number }} [options]
 * @returns {{ from: Date|null, to: Date|null }}
 * @throws {QueryValidationError}
 */
export function validateDateRange({ from, to } = {}, { maxRangeDays = getMaxRangeDays() } = {}) {
  const present = (v) => v !== undefined && v !== null && v !== '';
  const fromDate = present(from) ? parseIsoTimestamp(from, 'from') : null;
  const toDate = present(to) ? parseIsoTimestamp(to, 'to') : null;

  if (fromDate && toDate) {
    if (fromDate.getTime() > toDate.getTime()) {
      throw new QueryValidationError('"from" must be earlier than or equal to "to"', { field: 'from', code: 'inverted_range' });
    }
    if (toDate.getTime() - fromDate.getTime() > maxRangeDays * DAY_MS) {
      throw new QueryValidationError(
        `The requested range exceeds the maximum of ${maxRangeDays} days`,
        { field: 'to', code: 'range_too_large' },
      );
    }
  }

  return { from: fromDate, to: toDate };
}

/**
 * Validate a page-size value. Non-numeric input used to reach `.limit(NaN)`
 * and fail inside the database.
 *
 * @param {unknown} value
 * @param {{ defaultValue: number, max?: number }} options
 * @returns {number}
 * @throws {QueryValidationError}
 */
export function validateLimit(value, { defaultValue, max = 500 }) {
  if (value === undefined || value === null || value === '') return defaultValue;
  const n = typeof value === 'number' ? value : Number(String(value));
  if (!Number.isInteger(n) || n < 1 || n > max) {
    throw new QueryValidationError(`"limit" must be an integer between 1 and ${max}`, { field: 'limit', code: 'invalid_limit' });
  }
  return n;
}
