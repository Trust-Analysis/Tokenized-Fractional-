// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

/**
 * __tests__/sanitizationRoundTrip.test.js: plain text is stored raw and
 * encoded once on output (issue #1256).
 *
 * Covers: input -> storage round trips for &, <, >, " and ', no double
 * encoding across repeated saves, control-character handling, HTML and CSV
 * output encoding, and the legacy-escape backfill used by
 * scripts/backfill-unescape-plain-text.js.
 */

import { describe, test, expect } from '@jest/globals';
import validator from 'validator';
import { sanitizationService } from '../src/services/sanitizationService.js';
import { requireSanitization } from '../src/middleware/sanitizationMiddleware.js';
import {
  encodeHtml,
  encodeCsvField,
  decodeHtmlEntities,
  hasLegacyEntities,
  backfillLegacyString,
  backfillLegacyEscapes,
} from '../src/utils/outputEncoding.js';
import { parseArgs } from '../scripts/backfill-unescape-plain-text.js';

const SPECIALS = [
  ['ampersand', 'Smith & Sons'],
  ['less-than', 'a < b'],
  ['greater-than', 'b > a'],
  ['double quote', 'The "Flagship" Tower'],
  ['single quote', "O'Brien's Farm"],
  ['all together', `Tom & Jerry's "<Best>" Deal`],
  ['url with query', 'https://example.com/a/b?x=1&y=2'],
  ['backslash and backtick', 'C:\\path `code`'],
];

describe('plain-text round trip: input -> stored value', () => {
  test.each(SPECIALS)('%s is stored exactly as typed', (_label, input) => {
    expect(sanitizationService.sanitizeString(input)).toBe(input);
  });

  test.each(SPECIALS)('%s survives the request middleware unchanged when not HTML-shaped', (_label, input) => {
    if (/<[a-z/][^>]*>/i.test(input)) return; // HTML-shaped strings take the DOMPurify path
    const req = { body: { title: input }, query: {}, params: {} };
    requireSanitization(req, {}, () => {});
    expect(req.body.title).toBe(input);
  });

  test('repeated saves never double-encode', () => {
    let value = 'Smith & Sons';
    for (let i = 0; i < 5; i += 1) value = sanitizationService.sanitizeString(value);
    expect(value).toBe('Smith & Sons');
    expect(value).not.toContain('&amp;');
  });

  test.each(SPECIALS)('%s: stored -> encodeHtml -> decode returns the original', (_label, input) => {
    const stored = sanitizationService.sanitizeString(input);
    expect(decodeHtmlEntities(encodeHtml(stored))).toBe(input);
  });
});

describe('plain-text validation and normalisation', () => {
  test('removes control and bidi-override characters but keeps tab and newlines', () => {
    const input = 'a\u0000b\u0007c\td\ne\r\nf\u202Eg\u0085h';
    expect(sanitizationService.sanitizeString(input)).toBe('abc\td\ne\r\nfgh');
  });

  test('normalises to NFC', () => {
    const decomposed = 'Cafe\u0301';
    expect(sanitizationService.sanitizeString(decomposed)).toBe('Caf\u00e9');
  });

  test('truncates by code point without splitting surrogate pairs', () => {
    const out = sanitizationService.sanitizeString('ab\u{1F600}cd', 3);
    expect(out).toBe('ab\u{1F600}');
  });

  test('validatePlainText reports problems instead of silently fixing them', () => {
    expect(sanitizationService.validatePlainText('Smith & Sons')).toEqual({
      valid: true,
      errors: [],
      value: 'Smith & Sons',
    });
    expect(sanitizationService.validatePlainText('x\u0000').errors).toContain('control_characters');
    expect(sanitizationService.validatePlainText('abcd', { maxLength: 3 }).errors).toContain('too_long');
    expect(sanitizationService.validatePlainText('a\nb', { allowNewlines: false }).errors).toContain('newlines');
    expect(sanitizationService.validatePlainText('  ', { allowEmpty: false }).errors).toContain('empty');
    expect(sanitizationService.validatePlainText(42).errors).toEqual(['not_string']);
  });

  test('rich text still goes through DOMPurify in payload sanitization', () => {
    const { sanitized } = sanitizationService.sanitizePayload({ bio: '<b>Hi</b><script>x()</script>' });
    expect(sanitized.bio).toBe('<b>Hi</b>');
  });
});

describe('output encoding', () => {
  test('encodeHtml encodes &, <, >, quotes and backtick exactly once', () => {
    expect(encodeHtml(`&<>"'\``)).toBe('&amp;&lt;&gt;&quot;&#39;&#96;');
    expect(encodeHtml('Smith & Sons')).toBe('Smith &amp; Sons');
    expect(encodeHtml(null)).toBe('');
    expect(encodeHtml(12)).toBe('12');
  });

  test('encodeCsvField quotes, doubles quotes and neutralises formulas', () => {
    expect(encodeCsvField('Say "hello"')).toBe('"Say ""hello"""');
    expect(encodeCsvField('Smith & Sons')).toBe('"Smith & Sons"');
    expect(encodeCsvField('=HYPERLINK("http://x")')).toBe('"\'=HYPERLINK(""http://x"")"');
    expect(encodeCsvField('+1')).toBe('"\'+1"');
    expect(encodeCsvField('@SUM(A1)')).toBe('"\'@SUM(A1)"');
    expect(encodeCsvField(-5)).toBe('-5');
    expect(encodeCsvField(undefined)).toBe('""');
  });
});

describe('legacy-escape backfill', () => {
  test('decodes every entity validator.escape produces', () => {
    for (const [, input] of SPECIALS) {
      const legacy = validator.escape(input);
      expect(hasLegacyEntities(legacy) || legacy === input).toBe(true);
      expect(decodeHtmlEntities(legacy)).toBe(input);
    }
  });

  test('repairs double encoding', () => {
    expect(decodeHtmlEntities('Smith &amp;amp; Sons')).toBe('Smith & Sons');
    expect(decodeHtmlEntities('Smith &amp;amp;amp; Sons')).toBe('Smith & Sons');
    expect(decodeHtmlEntities('Smith &amp;amp; Sons', { maxPasses: 1 })).toBe('Smith &amp; Sons');
  });

  test('leaves rich text (literal < or >) and clean strings untouched', () => {
    expect(backfillLegacyString('<p>Tom &amp; Jerry</p>')).toBe('<p>Tom &amp; Jerry</p>');
    expect(backfillLegacyString('Plain text')).toBe('Plain text');
    expect(backfillLegacyString(42)).toBe(42);
  });

  test('walks stored records, skips rich-text keys and reports changes', () => {
    const stored = {
      C1: {
        title: 'Smith &amp; Sons',
        imageUrl: 'https:&#x2F;&#x2F;cdn.example.com&#x2F;a.png?w=1&amp;h=2',
        bio: 'Tom &amp; Jerry',
        tags: ['O&#x27;Brien', 'ok'],
        totalValuation: 100,
      },
    };
    const { value, changes } = backfillLegacyEscapes(stored, { skipKeys: ['bio'] });
    expect(value.C1).toEqual({
      title: 'Smith & Sons',
      imageUrl: 'https://cdn.example.com/a.png?w=1&h=2',
      bio: 'Tom &amp; Jerry',
      tags: ["O'Brien", 'ok'],
      totalValuation: 100,
    });
    expect(changes.map((c) => c.path).sort()).toEqual(['C1.imageUrl', 'C1.tags[0]', 'C1.title']);
    // Running the backfill twice is a no-op.
    expect(backfillLegacyEscapes(value, { skipKeys: ['bio'] }).changes).toEqual([]);
  });

  test('script argument parsing', () => {
    expect(parseArgs([])).toMatchObject({ apply: false, tables: [], skipKeys: ['bio'], maxPasses: 10 });
    expect(parseArgs(['--apply', '--table', 'webhooks:url,description', '--table', 'users:name:user_id'])).toMatchObject({
      apply: true,
      tables: [
        { table: 'webhooks', columns: ['url', 'description'], pk: 'id' },
        { table: 'users', columns: ['name'], pk: 'user_id' },
      ],
    });
    expect(() => parseArgs(['--max-passes', '0'])).toThrow('--max-passes');
    expect(() => parseArgs(['--nope'])).toThrow('unknown argument');
  });
});
