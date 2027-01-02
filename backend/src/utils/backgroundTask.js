// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

/**
 * src/utils/backgroundTask.js: observable fire-and-forget work (issue #1261).
 *
 * Cache invalidation, webhook dispatch and similar side effects must not fail
 * the request that triggered them, but they must not fail silently either.
 * `.catch(() => {})` hid outages (Redis down, webhook endpoints failing) from
 * logs and dashboards. Use these helpers instead:
 *
 *   runInBackground('cache.invalidate', cacheDel(key), { log, context: { key } });
 *
 * Every failure is logged with a stable `task` name and counted in the
 * `background_task_failures_total{task}` Prometheus counter.
 *
 * Kept dependency-light (logger + prom-client only) so low-level modules such
 * as cache.js can import it without import cycles.
 */

import prometheus from 'express-prom-bundle';
import { logger as rootLogger } from '../../logger.js';

const { promClient } = prometheus;

function getFailureCounter() {
  const name = 'background_task_failures_total';
  return promClient.register.getSingleMetric(name) || new promClient.Counter({
    name,
    help: 'Fire-and-forget background tasks that failed, by task name (issue #1261)',
    labelNames: ['task'],
  });
}

const failureCounter = getFailureCounter();

/** task -> timestamp of the last log line, for `throttleMs`. */
const lastLoggedAt = new Map();

/**
 * Record a background failure: structured log + metric.
 *
 * @param {string} task - Stable, low-cardinality task name (metric label).
 * @param {unknown} error
 * @param {{ log?: object, level?: 'error'|'warn'|'info'|'debug', context?: object, throttleMs?: number }} [options]
 *   throttleMs: log at most once per window per task (the metric still counts
 *   every failure). Use for hot paths such as per-request cache calls, where
 *   an outage would otherwise flood the logs.
 */
export function reportBackgroundFailure(task, error, {
  log = rootLogger, level = 'warn', context = {}, throttleMs = 0,
} = {}) {
  try {
    failureCounter.inc({ task });
  } catch (metricError) {
    // Metrics must never break the caller; fall through to logging.
    (log ?? rootLogger).debug?.({ task, err: metricError?.message }, 'Failed to record background task metric');
  }
  if (throttleMs > 0) {
    const now = Date.now();
    const last = lastLoggedAt.get(task) ?? -Infinity;
    if (now - last < throttleMs) return;
    lastLoggedAt.set(task, now);
  }
  const target = log && typeof log[level] === 'function' ? log : rootLogger;
  target[level]({
    task,
    err: error instanceof Error ? error.message : String(error),
    code: error?.code,
    ...context,
  }, `Background task failed: ${task}`);
}

/**
 * Attach failure reporting to a promise without awaiting it.
 *
 * @param {string} task
 * @param {Promise<unknown>|unknown} promise - Non-promises are ignored.
 * @param {{ log?: object, level?: string, context?: object }} [options]
 * @returns {Promise<unknown>|undefined} the observed promise (never rejects)
 */
export function runInBackground(task, promise, options = {}) {
  if (!promise || typeof promise.then !== 'function') return undefined;
  return promise.then(undefined, (error) => {
    reportBackgroundFailure(task, error, options);
    return undefined;
  });
}

/**
 * Returns an error handler for `.catch()` that reports under `task`.
 *
 *   await fs.unlink(p).catch(onBackgroundError('backup.cleanup', { context: { p } }));
 */
export function onBackgroundError(task, options = {}) {
  return (error) => {
    reportBackgroundFailure(task, error, options);
    return undefined;
  };
}
