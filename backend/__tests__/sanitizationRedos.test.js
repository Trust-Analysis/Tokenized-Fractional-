// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

/**
 * __tests__/sanitizationRedos.test.js: ReDoS and false-positive coverage for
 * SanitizationService (issue #1257).
 *
 * - Legitimate values that merely contain "$gt", "onload=", SQL keywords or
 *   the word "javascript" must not be flagged as injections.
 * - Real XSS / SQLi payloads must still be flagged.
 * - 1 MB adversarial inputs, shaped to trigger catastrophic backtracking in
 *   the previous patterns, must be processed in bounded time.
 */

import { performance } from 'perf_hooks';
import { sanitizationService } from '../src/services/sanitizationService.js';

const ONE_MB = 1024 * 1024;

// Generous ceiling so slow CI runners do not flake; the old patterns took
// many seconds (or never finished) on the same inputs.
const BUDGET_MS = 1500;

function timed(fn) {
  const start = performance.now();
  const result = fn();
  return { result, ms: performance.now() - start };
}

describe('SanitizationService: no false positives', () => {
  const legitimate = [
    ['MongoDB operator as data', '$gt'],
    ['other operators as data', 'Use $ne, $where and $regex in the Mongo course'],
    ['price notation', 'Floor price $gt 100 USDC'],
    ['prose mentioning onload=', 'Set onload= in the body tag to run code after load'],
    ['prose mentioning onerror=', 'The onerror= handler is documented on MDN'],
    ['escaped markup shown as text', 'Use &lt;script&gt; tags carefully'],
    ['SQL keywords in prose', 'Please select a plan, then update your profile and delete old drafts'],
    ['union in prose', 'The union selected a new representative'],
    ['javascript in prose', 'I love javascript: it is a great language'],
    ['quotes and dashes', "It's a \"great\" deal - truly"],
    ['harmless allowlisted markup', '<p>Hello <strong>world</strong></p>'],
    ['non-allowlisted but harmless markup', '<div><span>Plain layout</span></div>'],
    ['a plain URL', 'https://example.com/a?x=1&y=2'],
  ];

  test.each(legitimate)('%s is not flagged', (_label, input) => {
    expect(sanitizationService.detectInjection(input)).toBe(false);
  });

  test('payload sanitization does not mark legitimate values suspicious', () => {
    const { isSuspicious } = sanitizationService.sanitizePayload({
      filter: '$gt',
      note: 'onload= runs after the page loads',
      body: 'Please select the best option',
    });
    expect(isSuspicious).toBe(false);
  });
});

describe('SanitizationService: real payloads are still flagged', () => {
  const malicious = [
    ['script element', '<script>alert(1)</script>'],
    ['unterminated script element', '<script src=//evil.example>'],
    ['img onerror', '<img src=x onerror=alert(1)>'],
    ['svg onload', '<svg onload=alert(1)>'],
    ['event handler on an allowlisted tag', '<a href="/x" onclick="steal()">x</a>'],
    ['javascript URL in a link', '<a href="javascript:alert(1)">x</a>'],
    ['javascript URL as a whole value', 'javascript:alert(document.cookie)'],
    ['obfuscated javascript URL', '\u0001 JaVaScRiPt :alert(1)'],
    ['iframe', '<iframe src="https://evil.example"></iframe>'],
    ['UNION SELECT', "1 UNION ALL SELECT password FROM users"],
    ['stacked DROP TABLE', "x'; DROP TABLE users; --"],
    ['tautology', "' OR '1'='1"],
    ['tautology without spaces', "'OR 1=1"],
    ['comment terminator', "admin'--"],
    ['time-based', "1' AND pg_sleep(5)--"],
  ];

  test.each(malicious)('%s is flagged', (_label, input) => {
    expect(sanitizationService.detectInjection(input)).toBe(true);
  });

  test('payload sanitization still neutralises and flags XSS', () => {
    const { sanitized, isSuspicious } = sanitizationService.sanitizePayload({
      bio: '<b>Hi</b><img src=x onerror=alert(1)>',
    });
    expect(isSuspicious).toBe(true);
    expect(sanitized.bio).not.toMatch(/onerror/i);
  });
});

describe('SanitizationService: 1 MB ReDoS benchmark', () => {
  const adversarial = [
    // Old xssPatterns: `<script.*?>.*?<\/script>` with no closing tag.
    ['repeated unterminated <script', '<script'.repeat(Math.ceil(ONE_MB / 7))],
    // Old looksLikeHtml: `<[a-z/][^>]*>` is quadratic on "<a<a<a...".
    ['repeated "<a" with no ">"', '<a'.repeat(ONE_MB / 2)],
    // Old sqlInjectionPatterns: `['"]\s*OR\s*...` over long whitespace runs.
    ['quote followed by 1 MB of spaces', `'${' '.repeat(ONE_MB)}`],
    ['alternating quotes and spaces', "' ".repeat(ONE_MB / 2)],
    ['1 MB of a single character', 'a'.repeat(ONE_MB)],
    ['nested-looking tags', '<p '.repeat(Math.ceil(ONE_MB / 3))],
  ];

  test.each(adversarial)('detectInjection on %s stays within budget', (_label, input) => {
    expect(input.length).toBeGreaterThanOrEqual(ONE_MB);
    const { ms } = timed(() => sanitizationService.detectInjection(input));
    expect(ms).toBeLessThan(BUDGET_MS);
  });

  test.each(adversarial)('sanitizePayload on %s stays within budget and caps length', (_label, input) => {
    const { result, ms } = timed(() => sanitizationService.sanitizePayload({ field: input }));
    expect(ms).toBeLessThan(BUDGET_MS);
    expect(typeof result.sanitized.field).toBe('string');
    // Escaping can lengthen the capped value (e.g. ' -> &#x27;), but never
    // beyond a small multiple of the 10 000 character cap.
    expect(result.sanitized.field.length).toBeLessThanOrEqual(10000 * 6);
  });

  test('a body of many 1 MB fields is still bounded per field', () => {
    const payload = Object.fromEntries(
      Array.from({ length: 5 }, (_, i) => [`f${i}`, '<a'.repeat(ONE_MB / 2)]),
    );
    const { ms } = timed(() => sanitizationService.sanitizePayload(payload));
    expect(ms).toBeLessThan(BUDGET_MS * 2);
  });
});
