// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

/**
 * __tests__/dateRangeValidator.test.js: strict ISO-8601 `from` / `to`
 * validation (issue #1258).
 */

import { describe, expect, test } from '@jest/globals';
import {
  DEFAULT_MAX_RANGE_DAYS,
  QueryValidationError,
  getMaxRangeDays,
  parseIsoTimestamp,
  validateDateRange,
  validateLimit,
} from '../src/validators/dateRangeValidator.js';

const codeOf = (fn) => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(QueryValidationError);
    expect(error.status).toBe(400);
    return error.code;
  }
  throw new Error('expected a QueryValidationError');
};

describe('parseIsoTimestamp', () => {
  test.each([
    ['2026-01-31', '2026-01-31T00:00:00.000Z'],
    ['2026-01-31T12:00Z', '2026-01-31T12:00:00.000Z'],
    ['2026-01-31T12:00:00Z', '2026-01-31T12:00:00.000Z'],
    ['2026-01-31T12:00:00.5Z', '2026-01-31T12:00:00.500Z'],
    ['2026-01-31T12:00:00.123456Z', '2026-01-31T12:00:00.123Z'],
    ['2026-01-31T12:00:00+01:00', '2026-01-31T11:00:00.000Z'],
    ['2026-01-31T12:00:00-0530', '2026-01-31T17:30:00.000Z'],
    ['2024-02-29T00:00:00Z', '2024-02-29T00:00:00.000Z'],
  ])('accepts %s', (input, iso) => {
    expect(parseIsoTimestamp(input, 'from').toISOString()).toBe(iso);
  });

  test.each([
    ['free text', 'yesterday'],
    ['empty string', ''],
    ['epoch number as string', '1767225600'],
    ['US date format', '01/31/2026'],
    ['time without a zone', '2026-01-31T12:00:00'],
    ['space separator', '2026-01-31 12:00:00Z'],
    ['impossible day', '2026-02-30'],
    ['non-leap Feb 29', '2026-02-29'],
    ['month 13', '2026-13-01'],
    ['hour 24', '2026-01-31T24:00:00Z'],
    ['minute 60', '2026-01-31T12:60:00Z'],
    ['bad offset', '2026-01-31T12:00:00+25:00'],
    ['trailing garbage', '2026-01-31T12:00:00Zjunk'],
    ['SQL in the value', "2026-01-31' OR '1'='1"],
    ['over-long input', `2026-01-31T12:00:00.${'1'.repeat(100)}Z`],
  ])('rejects %s', (_label, input) => {
    expect(codeOf(() => parseIsoTimestamp(input, 'from'))).toBe('invalid_timestamp');
  });

  test('rejects a repeated query parameter (array value)', () => {
    expect(codeOf(() => parseIsoTimestamp(['2026-01-01', '2026-01-02'], 'from'))).toBe('duplicate_parameter');
  });

  test('rejects non-string values', () => {
    expect(codeOf(() => parseIsoTimestamp({ $gt: '' }, 'from'))).toBe('invalid_timestamp');
    expect(codeOf(() => parseIsoTimestamp(42, 'to'))).toBe('invalid_timestamp');
  });

  test('names the offending field in the message', () => {
    try {
      parseIsoTimestamp('nope', 'to');
    } catch (error) {
      expect(error.field).toBe('to');
      expect(error.message).toMatch(/"to"/);
    }
  });
});

describe('validateDateRange', () => {
  test('both bounds optional', () => {
    expect(validateDateRange({})).toEqual({ from: null, to: null });
    expect(validateDateRange({ from: '', to: undefined })).toEqual({ from: null, to: null });
    expect(validateDateRange({ from: '2026-01-01' }).to).toBeNull();
  });

  test('from equal to to is a valid (boundary) range', () => {
    const { from, to } = validateDateRange({ from: '2026-01-01T00:00:00Z', to: '2026-01-01T00:00:00Z' });
    expect(from.getTime()).toBe(to.getTime());
  });

  test('inverted range is rejected', () => {
    expect(codeOf(() => validateDateRange({ from: '2026-02-01', to: '2026-01-01' }))).toBe('inverted_range');
  });

  test('inverted by one millisecond is rejected', () => {
    expect(codeOf(() => validateDateRange({
      from: '2026-01-01T00:00:00.001Z',
      to: '2026-01-01T00:00:00.000Z',
    }))).toBe('inverted_range');
  });

  test('exactly the maximum span is allowed; one millisecond more is not', () => {
    expect(() => validateDateRange(
      { from: '2026-01-01T00:00:00Z', to: '2026-01-11T00:00:00Z' },
      { maxRangeDays: 10 },
    )).not.toThrow();
    expect(codeOf(() => validateDateRange(
      { from: '2026-01-01T00:00:00Z', to: '2026-01-11T00:00:00.001Z' },
      { maxRangeDays: 10 },
    ))).toBe('range_too_large');
  });

  test('default maximum is 366 days', () => {
    expect(DEFAULT_MAX_RANGE_DAYS).toBe(366);
    expect(() => validateDateRange(
      { from: '2026-01-01T00:00:00Z', to: '2027-01-02T00:00:00Z' },
      { maxRangeDays: DEFAULT_MAX_RANGE_DAYS },
    )).not.toThrow();
    expect(codeOf(() => validateDateRange(
      { from: '2025-01-01', to: '2027-01-01' },
      { maxRangeDays: DEFAULT_MAX_RANGE_DAYS },
    ))).toBe('range_too_large');
  });

  test('the maximum is configurable via TIME_WINDOW_MAX_RANGE_DAYS', () => {
    expect(getMaxRangeDays({ TIME_WINDOW_MAX_RANGE_DAYS: '30' })).toBe(30);
    expect(getMaxRangeDays({ TIME_WINDOW_MAX_RANGE_DAYS: 'abc' })).toBe(DEFAULT_MAX_RANGE_DAYS);
    expect(getMaxRangeDays({ TIME_WINDOW_MAX_RANGE_DAYS: '-5' })).toBe(DEFAULT_MAX_RANGE_DAYS);
    expect(getMaxRangeDays({})).toBe(DEFAULT_MAX_RANGE_DAYS);
  });
});

describe('validateLimit', () => {
  test.each([
    [undefined, 50],
    ['', 50],
    ['1', 1],
    ['500', 500],
    [25, 25],
  ])('%p -> %p', (input, expected) => {
    expect(validateLimit(input, { defaultValue: 50 })).toBe(expected);
  });

  test.each(['0', '-1', '501', 'abc', '1.5', '10abc', 'NaN'])('rejects %p', (input) => {
    expect(codeOf(() => validateLimit(input, { defaultValue: 50 }))).toBe('invalid_limit');
  });
});
