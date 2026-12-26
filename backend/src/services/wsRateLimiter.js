// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

/**
 * src/services/wsRateLimiter.js — Per-connection token-bucket rate limiting
 * for incoming WebSocket action frames (issue #1250).
 *
 * Each connection gets its own bucket. Every action frame (`subscribe`,
 * `unsubscribe`, `ping`, `request_missing_messages`, unknown actions and
 * unparseable frames alike) costs one token. Tokens refill continuously at
 * `refillPerSecond` up to `capacity`, so a client can burst up to `capacity`
 * frames and then sustain `refillPerSecond` frames per second.
 *
 * A frame that arrives with an empty bucket is a violation: it is dropped and
 * the client is warned. Violations decay over `violationWindowMs`; once a
 * client racks up more than `maxViolations` inside that window it is a repeat
 * offender and the caller is told to disconnect it.
 *
 * The clock is injectable so tests stay deterministic.
 */

/** Close code sent to repeat offenders. 1008 = Policy Violation (RFC 6455). */
export const WS_RATE_LIMIT_CLOSE_CODE = 1008;
export const WS_RATE_LIMIT_CLOSE_REASON = 'rate_limit_exceeded';

/** Verdicts returned by {@link WsConnectionRateLimiter#consume}. */
export const RATE_LIMIT_VERDICT = Object.freeze({
  ALLOW: 'allow',
  THROTTLE: 'throttle',
  DISCONNECT: 'disconnect',
});

function positiveNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Read limiter configuration from the environment, with safe defaults.
 *
 * WS_RATE_LIMIT_CAPACITY            burst size in frames             (default 20)
 * WS_RATE_LIMIT_REFILL_PER_SEC      sustained frames per second      (default 5)
 * WS_RATE_LIMIT_MAX_VIOLATIONS      violations tolerated per window  (default 10)
 * WS_RATE_LIMIT_VIOLATION_WINDOW_MS window for counting violations   (default 60000)
 * WS_RATE_LIMIT_ENABLED             set to "false" to disable        (default true)
 */
export function getWsRateLimitConfig(env = process.env) {
  return {
    enabled: env.WS_RATE_LIMIT_ENABLED !== 'false',
    capacity: positiveNumber(env.WS_RATE_LIMIT_CAPACITY, 20),
    refillPerSecond: positiveNumber(env.WS_RATE_LIMIT_REFILL_PER_SEC, 5),
    maxViolations: positiveNumber(env.WS_RATE_LIMIT_MAX_VIOLATIONS, 10),
    violationWindowMs: positiveNumber(env.WS_RATE_LIMIT_VIOLATION_WINDOW_MS, 60_000),
  };
}

/**
 * Classic token bucket with continuous refill.
 */
export class TokenBucket {
  constructor({ capacity, refillPerSecond, now = Date.now }) {
    this.capacity = capacity;
    this.refillPerSecond = refillPerSecond;
    this.now = now;
    this.tokens = capacity;
    this.lastRefill = now();
  }

  refill() {
    const current = this.now();
    const elapsedMs = Math.max(0, current - this.lastRefill);
    if (elapsedMs > 0) {
      const refilled = this.tokens + (elapsedMs / 1000) * this.refillPerSecond;
      this.tokens = Math.min(this.capacity, refilled);
      this.lastRefill = current;
    }
  }

  /**
   * Try to take `cost` tokens. Returns true when the frame may proceed.
   */
  tryRemove(cost = 1) {
    this.refill();
    if (this.tokens >= cost) {
      this.tokens -= cost;
      return true;
    }
    return false;
  }
}

/**
 * Token bucket plus repeat-offender tracking for a single connection.
 */
export class WsConnectionRateLimiter {
  constructor(config = getWsRateLimitConfig(), now = Date.now) {
    this.config = config;
    this.now = now;
    this.bucket = new TokenBucket({
      capacity: config.capacity,
      refillPerSecond: config.refillPerSecond,
      now,
    });
    this.violationTimestamps = [];
    this.totalViolations = 0;
  }

  /** Violations still inside the sliding window. */
  get recentViolations() {
    this.pruneViolations();
    return this.violationTimestamps.length;
  }

  pruneViolations() {
    const cutoff = this.now() - this.config.violationWindowMs;
    while (this.violationTimestamps.length > 0 && this.violationTimestamps[0] <= cutoff) {
      this.violationTimestamps.shift();
    }
  }

  /**
   * Account for one incoming frame.
   * @returns {'allow'|'throttle'|'disconnect'}
   */
  consume(cost = 1) {
    if (!this.config.enabled) return RATE_LIMIT_VERDICT.ALLOW;
    if (this.bucket.tryRemove(cost)) return RATE_LIMIT_VERDICT.ALLOW;

    this.pruneViolations();
    this.violationTimestamps.push(this.now());
    this.totalViolations += 1;

    return this.violationTimestamps.length > this.config.maxViolations
      ? RATE_LIMIT_VERDICT.DISCONNECT
      : RATE_LIMIT_VERDICT.THROTTLE;
  }
}
