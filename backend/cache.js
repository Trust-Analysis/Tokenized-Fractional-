// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

import Redis from 'ioredis';
import { readFileSync } from 'fs';
import { reportBackgroundFailure } from './src/utils/backgroundTask.js';

const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';
export const CACHE_TTL = parseInt(process.env.CACHE_TTL_SECONDS) || 60;

let client = null;

/**
 * The cache is an optimisation: every helper falls back (miss / no-op) when
 * Redis is unavailable, so callers never fail because of it. Failures are
 * still counted on every call and logged at most once a minute per operation
 * (issue #1261), so an outage is visible without flooding the logs.
 */
const CACHE_LOG_THROTTLE_MS = 60_000;
function reportCacheError(op, error, context) {
  reportBackgroundFailure(`cache.${op}`, error, { throttleMs: CACHE_LOG_THROTTLE_MS, context });
}

/**
 * Build ioredis TLS options from environment variables.
 *
 * Relevant env vars:
 *   REDIS_TLS=true                       — enable TLS (required to activate)
 *   REDIS_TLS_CA=/path/to/ca.crt         — CA certificate for server validation
 *   REDIS_TLS_CERT=/path/to/client.crt   — client certificate (mTLS)
 *   REDIS_TLS_KEY=/path/to/client.key    — client private key (mTLS)
 *   REDIS_TLS_REJECT_UNAUTHORIZED=true   — reject connections with invalid certs
 *                                          (default: true; set false only in dev)
 */
export function buildTlsOptions() {
  if (process.env.REDIS_TLS !== 'true') return null;

  // Default to strict validation; allow override for local dev with self-signed certs
  const rejectUnauthorized = process.env.REDIS_TLS_REJECT_UNAUTHORIZED !== 'false';

  const tls = { rejectUnauthorized };

  // CA certificate — validate Redis server identity
  if (process.env.REDIS_TLS_CA) {
    tls.ca = readFileSync(process.env.REDIS_TLS_CA);
  }

  // Client certificate + key for mutual TLS (mTLS)
  if (process.env.REDIS_TLS_CERT) {
    tls.cert = readFileSync(process.env.REDIS_TLS_CERT);
  }
  if (process.env.REDIS_TLS_KEY) {
    tls.key = readFileSync(process.env.REDIS_TLS_KEY);
  }

  return tls;
}

function connect() {
  const tlsOptions = buildTlsOptions();

  const c = new Redis(REDIS_URL, {
    lazyConnect: true,
    maxRetriesPerRequest: 0,
    enableOfflineQueue: false,
    connectTimeout: 2000,
    ...(tlsOptions && { tls: tlsOptions }),
  });
  // ioredis emits 'error' on every failed reconnect; without a listener the
  // process would crash. Report (throttled) instead of discarding.
  c.on('error', (error) => reportCacheError('connection', error));
  c.connect().catch((error) => reportCacheError('connect', error));
  return c;
}

// Called once at startup (non-test environments)
export function initClient() {
  if (!client) client = connect();
}

// Allow tests to inject a mock or null (disabled)
export function setClient(mock) {
  client = mock;
}

export async function cacheGet(key) {
  if (!client) return null;
  try {
    const val = await client.get(key);
    return val ? JSON.parse(val) : null;
  } catch (error) {
    reportCacheError('get', error);
    return null;
  }
}

export async function cacheSet(key, value) {
  if (!client) return;
  try {
    await client.set(key, JSON.stringify(value), 'EX', CACHE_TTL);
  } catch (error) {
    reportCacheError('set', error);
  }
}

export async function cacheDel(...keys) {
  if (!client) return;
  try {
    await client.del(...keys);
  } catch (error) {
    // A failed invalidation can serve stale data until CACHE_TTL expires.
    reportCacheError('invalidate', error, { keys: keys.length });
  }
}

export async function cacheDelPrefix(prefix) {
  if (!client) return;
  try {
    let cursor = '0';
    do {
      const [nextCursor, keys] = await client.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 100);
      cursor = nextCursor;
      if (keys.length > 0) await client.del(...keys);
    } while (cursor !== '0');
  } catch (error) {
    // Cache invalidation must not prevent the underlying database write.
    reportCacheError('invalidatePrefix', error, { prefix });
  }
}
