// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

// Unit tests for the Wasm size gate (issue #1255). Run: node --test scripts/check-wasm-size.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from './check-wasm-size.mjs';

const budgets = {
  hardLimitBytes: 100_000,
  defaults: { maxGrowthBytes: 1_000, maxGrowthPercent: 5 },
  contracts: {
    big: { maxBytes: 90_000 },
    small: { maxBytes: 200_000 }, // clamped to the hard limit
    tuned: { maxBytes: 90_000, maxGrowthBytes: 10, maxGrowthPercent: 0 },
  },
};

test('passes when every contract is within budget', () => {
  const r = evaluate({ budgets, sizes: { big: 50_000, small: 10_000, tuned: 1_000 } });
  assert.deepEqual(r.failures, []);
  assert.ok(r.rows.every((row) => row.status === 'ok'));
});

test('fails a missing artifact', () => {
  const r = evaluate({ budgets, sizes: { big: 50_000, small: 10_000 } });
  assert.match(r.failures.join('\n'), /tuned: tuned\.wasm was not built/);
});

test('fails a contract over its own limit and clamps limits to the hard limit', () => {
  const r = evaluate({ budgets, sizes: { big: 95_000, small: 100_001, tuned: 1 } });
  assert.equal(r.failures.length, 2);
  assert.equal(r.rows.find((x) => x.name === 'small').maxBytes, 100_000);
});

test('growth must exceed BOTH the byte and the percent budget to fail', () => {
  // +2_000 B but only +2.5%: allowed.
  let r = evaluate({ budgets, sizes: { big: 82_000, small: 1, tuned: 1 }, baseSizes: { big: 80_000 } });
  assert.deepEqual(r.failures, []);
  // +900 B, +9%: under the byte budget, allowed.
  r = evaluate({ budgets, sizes: { big: 10_900, small: 1, tuned: 1 }, baseSizes: { big: 10_000 } });
  assert.deepEqual(r.failures, []);
  // +2_000 B, +20%: fails.
  r = evaluate({ budgets, sizes: { big: 12_000, small: 1, tuned: 1 }, baseSizes: { big: 10_000 } });
  assert.match(r.failures[0], /big: grew 2,000 B \(\+20\.0%\)/);
});

test('per-contract growth budgets override the defaults', () => {
  const r = evaluate({ budgets, sizes: { big: 1, small: 1, tuned: 1_011 }, baseSizes: { tuned: 1_000 } });
  assert.equal(r.failures.length, 1);
});

test('--allow-growth downgrades growth failures to warnings but never hard limits', () => {
  const r = evaluate({
    budgets,
    sizes: { big: 12_000, small: 100_500, tuned: 1 },
    baseSizes: { big: 10_000 },
    allowGrowth: true,
  });
  assert.equal(r.warnings.length, 1);
  assert.equal(r.failures.length, 1);
  assert.match(r.failures[0], /small: .* exceeds its limit/);
});

test('a contract with no base build is not growth-checked', () => {
  const r = evaluate({ budgets, sizes: { big: 50_000, small: 1, tuned: 1 }, baseSizes: {} });
  assert.deepEqual(r.failures, []);
  assert.equal(r.rows[0].delta, null);
});
