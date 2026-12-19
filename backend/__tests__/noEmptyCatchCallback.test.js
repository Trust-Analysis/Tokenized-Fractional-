// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

/**
 * __tests__/noEmptyCatchCallback.test.js: the custom ESLint rule that bans
 * silent rejection handlers (issue #1261), and the background-task helpers
 * that replace them.
 */

import { createRequire } from 'module';
import { describe, expect, jest, test } from '@jest/globals';
import {
  onBackgroundError,
  reportBackgroundFailure,
  runInBackground,
} from '../src/utils/backgroundTask.js';

const require = createRequire(import.meta.url);
const { RuleTester } = require('eslint');
const rule = require('../eslint-rules/no-empty-catch-callback.js');

describe('no-empty-catch-callback', () => {
  const tester = new RuleTester({ parserOptions: { ecmaVersion: 2022, sourceType: 'module' } });
  const error = { messageId: 'emptyCatch' };

  // RuleTester registers its own describe/it blocks.
  tester.run('no-empty-catch-callback', rule, {
    valid: [
      'p.catch((err) => logger.warn({ err }, "failed"));',
      'p.catch(onBackgroundError("cache.invalidate"));',
      'p.catch(handleError);',
      'p.catch(() => {\n  // handled by load() callers\n});',
      'p.catch(function () { /* intentionally ignored: best-effort cleanup */ });',
      'p.then(ok);',
      'p.then(ok, (err) => report(err));',
      'try { a(); } catch (e) { report(e); }',
      'promise.finally(() => {});',
      'obj.catchAll(() => {});',
    ],
    invalid: [
      { code: 'p.catch(() => {});', errors: [error] },
      { code: 'p.catch((e) => {});', errors: [error] },
      { code: 'p.catch(function () {});', errors: [error] },
      { code: 'p.catch(async () => {});', errors: [error] },
      { code: 'p.catch(() => undefined);', errors: [error] },
      { code: 'p.catch(() => null);', errors: [error] },
      { code: 'p.catch(() => void 0);', errors: [error] },
      { code: 'p["catch"](() => {});', errors: [error] },
      { code: 'p.then(ok, () => {});', errors: [error] },
      { code: 'cacheDel(key).catch(() => {});', errors: [error] },
      { code: 'await fs.unlink(p).catch(() => {});', errors: [error], parserOptions: { ecmaVersion: 2022, sourceType: 'module' } },
    ],
  });
});

describe('background task reporting', () => {
  const makeLog = () => ({ warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() });

  test('runInBackground logs a rejection with the task name and never rejects', async () => {
    const log = makeLog();
    const observed = runInBackground('webhook.dispatch', Promise.reject(new Error('ECONNREFUSED')), {
      log,
      context: { contractId: 'C1' },
    });
    await expect(observed).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ task: 'webhook.dispatch', err: 'ECONNREFUSED', contractId: 'C1' }),
      'Background task failed: webhook.dispatch',
    );
  });

  test('runInBackground ignores non-promises and successful promises', async () => {
    const log = makeLog();
    expect(runInBackground('x', undefined, { log })).toBeUndefined();
    await runInBackground('x', Promise.resolve(1), { log });
    expect(log.warn).not.toHaveBeenCalled();
  });

  test('onBackgroundError honours the requested level', async () => {
    const log = makeLog();
    await Promise.reject(new Error('stripe down')).catch(onBackgroundError('billing.createSubscription', { log, level: 'error' }));
    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ task: 'billing.createSubscription' }), expect.any(String));
    expect(log.warn).not.toHaveBeenCalled();
  });

  test('throttleMs limits log lines but every failure is still counted', () => {
    const log = makeLog();
    const task = `cache.test.${Date.now()}`;
    for (let i = 0; i < 5; i += 1) {
      reportBackgroundFailure(task, new Error('redis down'), { log, throttleMs: 60_000 });
    }
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  test('failures increment background_task_failures_total', async () => {
    const { default: prometheus } = await import('express-prom-bundle');
    const counter = prometheus.promClient.register.getSingleMetric('background_task_failures_total');
    const task = `metric.test.${Date.now()}`;
    reportBackgroundFailure(task, new Error('boom'), { log: makeLog() });
    reportBackgroundFailure(task, new Error('boom'), { log: makeLog() });
    const { values } = await counter.get();
    expect(values.find((v) => v.labels.task === task)?.value).toBe(2);
  });
});
