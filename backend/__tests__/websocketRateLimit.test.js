// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

/**
 * __tests__/websocketRateLimit.test.js — Per-connection token-bucket rate
 * limiting of incoming WebSocket action frames (issue #1250).
 *
 * Unit tests cover the bucket and the repeat-offender tracker with a fake
 * clock; integration tests drive WebSocketManager.registerConnection() with a
 * mock socket and check that normal bursts pass, excess frames are throttled,
 * and repeat offenders are closed with 1008 and removed from every registry.
 */

import { EventEmitter } from 'node:events';
import { describe, test, expect, beforeEach } from '@jest/globals';
import {
  TokenBucket,
  WsConnectionRateLimiter,
  getWsRateLimitConfig,
  RATE_LIMIT_VERDICT,
  WS_RATE_LIMIT_CLOSE_CODE,
  WS_RATE_LIMIT_CLOSE_REASON,
} from '../src/services/wsRateLimiter.js';
import { WebSocketManager, WS_CLOSE_CODES, WS_EVENT_TYPES } from '../websocket.js';

/** Controllable clock. */
function fakeClock(start = 1_000_000) {
  let t = start;
  const now = () => t;
  now.advance = (ms) => {
    t += ms;
  };
  return now;
}

/** Minimal stand-in for a `ws` socket. */
class MockSocket extends EventEmitter {
  constructor() {
    super();
    this.readyState = 1; // OPEN
    this.sent = [];
    this.closeCalls = [];
    this.terminated = false;
  }

  send(payload) {
    this.sent.push(JSON.parse(payload));
  }

  close(code, reason) {
    this.closeCalls.push({ code, reason });
    this.readyState = 3;
  }

  terminate() {
    this.terminated = true;
    this.readyState = 3;
  }

  ping() {}

  messagesOfType(type) {
    return this.sent.filter((m) => m.type === type);
  }
}

const frame = (obj) => Buffer.from(JSON.stringify(obj));

describe('TokenBucket', () => {
  test('allows a burst up to capacity, then refuses', () => {
    const now = fakeClock();
    const bucket = new TokenBucket({ capacity: 3, refillPerSecond: 1, now });

    expect(bucket.tryRemove()).toBe(true);
    expect(bucket.tryRemove()).toBe(true);
    expect(bucket.tryRemove()).toBe(true);
    expect(bucket.tryRemove()).toBe(false);
  });

  test('refills continuously and never above capacity', () => {
    const now = fakeClock();
    const bucket = new TokenBucket({ capacity: 2, refillPerSecond: 2, now });

    bucket.tryRemove();
    bucket.tryRemove();
    expect(bucket.tryRemove()).toBe(false);

    now.advance(500); // +1 token
    expect(bucket.tryRemove()).toBe(true);
    expect(bucket.tryRemove()).toBe(false);

    now.advance(60_000); // long idle: capped at capacity
    expect(bucket.tryRemove()).toBe(true);
    expect(bucket.tryRemove()).toBe(true);
    expect(bucket.tryRemove()).toBe(false);
  });
});

describe('WsConnectionRateLimiter', () => {
  const config = {
    enabled: true,
    capacity: 2,
    refillPerSecond: 1,
    maxViolations: 2,
    violationWindowMs: 10_000,
  };

  test('throttles, then asks for a disconnect past maxViolations', () => {
    const now = fakeClock();
    const limiter = new WsConnectionRateLimiter(config, now);

    expect(limiter.consume()).toBe(RATE_LIMIT_VERDICT.ALLOW);
    expect(limiter.consume()).toBe(RATE_LIMIT_VERDICT.ALLOW);
    expect(limiter.consume()).toBe(RATE_LIMIT_VERDICT.THROTTLE); // violation 1
    expect(limiter.consume()).toBe(RATE_LIMIT_VERDICT.THROTTLE); // violation 2
    expect(limiter.consume()).toBe(RATE_LIMIT_VERDICT.DISCONNECT); // violation 3 > 2
  });

  test('violations age out of the window', () => {
    const now = fakeClock();
    const limiter = new WsConnectionRateLimiter({ ...config, refillPerSecond: 0.0001 }, now);

    limiter.consume();
    limiter.consume();
    expect(limiter.consume()).toBe(RATE_LIMIT_VERDICT.THROTTLE);
    expect(limiter.consume()).toBe(RATE_LIMIT_VERDICT.THROTTLE);
    expect(limiter.recentViolations).toBe(2);

    now.advance(10_001);
    expect(limiter.recentViolations).toBe(0);
    // Bucket still empty, but the window was reset: a throttle, not a disconnect.
    expect(limiter.consume()).toBe(RATE_LIMIT_VERDICT.THROTTLE);
  });

  test('can be disabled', () => {
    const limiter = new WsConnectionRateLimiter({ ...config, enabled: false }, fakeClock());
    for (let i = 0; i < 100; i += 1) {
      expect(limiter.consume()).toBe(RATE_LIMIT_VERDICT.ALLOW);
    }
  });

  test('reads configuration from the environment with safe fallbacks', () => {
    expect(
      getWsRateLimitConfig({
        WS_RATE_LIMIT_CAPACITY: '50',
        WS_RATE_LIMIT_REFILL_PER_SEC: '10',
        WS_RATE_LIMIT_MAX_VIOLATIONS: '3',
        WS_RATE_LIMIT_VIOLATION_WINDOW_MS: '5000',
      }),
    ).toEqual({
      enabled: true,
      capacity: 50,
      refillPerSecond: 10,
      maxViolations: 3,
      violationWindowMs: 5000,
    });

    const fallback = getWsRateLimitConfig({
      WS_RATE_LIMIT_CAPACITY: 'nope',
      WS_RATE_LIMIT_ENABLED: 'false',
    });
    expect(fallback.capacity).toBe(20);
    expect(fallback.enabled).toBe(false);
  });

  test('uses close code 1008 (policy violation)', () => {
    expect(WS_RATE_LIMIT_CLOSE_CODE).toBe(1008);
    expect(WS_CLOSE_CODES.RATE_LIMITED).toBe(1008);
  });
});

describe('WebSocketManager rate limiting (integration)', () => {
  let now;
  let manager;

  beforeEach(() => {
    now = fakeClock();
    manager = new WebSocketManager({
      now,
      heartbeatIntervalMs: 60_000,
      rateLimit: {
        enabled: true,
        capacity: 5,
        refillPerSecond: 5,
        maxViolations: 3,
        violationWindowMs: 60_000,
      },
    });
  });

  function connect() {
    const ws = new MockSocket();
    const clientId = manager.registerConnection(ws);
    return { ws, clientId };
  }

  test('a normal burst within capacity is processed', () => {
    const { ws, clientId } = connect();

    ws.emit('message', frame({ action: 'subscribe', topic: 'assets' }));
    ws.emit('message', frame({ action: 'subscribe', topic: 'share-purchases' }));
    ws.emit('message', frame({ action: 'ping' }));
    ws.emit('message', frame({ action: 'unsubscribe', topic: 'assets' }));
    ws.emit('message', frame({ action: 'ping' }));

    expect(ws.messagesOfType(WS_EVENT_TYPES.SUBSCRIPTION_CONFIRMED)).toHaveLength(2);
    expect(ws.messagesOfType('pong')).toHaveLength(2);
    expect(ws.messagesOfType(WS_EVENT_TYPES.RATE_LIMITED)).toHaveLength(0);
    expect(manager.subscriptions.get('share-purchases').has(clientId)).toBe(true);
    expect(manager.counters.rateLimitedFrames).toBe(0);
  });

  test('sustained traffic at the refill rate is never throttled', () => {
    const { ws } = connect();
    for (let i = 0; i < 50; i += 1) {
      ws.emit('message', frame({ action: 'ping' }));
      now.advance(200); // 5/s == refill rate
    }
    expect(ws.messagesOfType('pong')).toHaveLength(50);
    expect(manager.counters.rateLimitedFrames).toBe(0);
  });

  test('frames beyond the burst are dropped and the client is warned once per second', () => {
    const { ws, clientId } = connect();

    for (let i = 0; i < 5; i += 1) ws.emit('message', frame({ action: 'ping' }));
    // Two over the limit, same instant.
    ws.emit('message', frame({ action: 'subscribe', topic: 'assets' }));
    ws.emit('message', frame({ action: 'ping' }));

    expect(ws.messagesOfType('pong')).toHaveLength(5);
    expect(manager.subscriptions.has('assets')).toBe(false);
    const warnings = ws.messagesOfType(WS_EVENT_TYPES.RATE_LIMITED);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ code: 'RATE_LIMITED', maxViolations: 3 });
    expect(manager.counters.rateLimitedFrames).toBe(2);
    // Still connected: throttled, not disconnected.
    expect(manager.clients.has(clientId)).toBe(true);
    expect(ws.closeCalls).toHaveLength(0);
  });

  test('malformed frames also consume tokens', () => {
    const { ws } = connect();
    for (let i = 0; i < 6; i += 1) ws.emit('message', Buffer.from('not json'));
    expect(manager.counters.rateLimitedFrames).toBe(1);
  });

  test('a repeat offender is closed with 1008 and removed from all registries', () => {
    const { ws, clientId } = connect();
    ws.emit('message', frame({ action: 'subscribe', topic: 'assets' }));
    ws.emit('message', frame({ action: 'subscribe', topic: 'marketplace-status' }));
    expect(manager.subscriptions.get('assets').has(clientId)).toBe(true);

    // Flood: 3 tokens left, then 3 throttles, then the 4th violation disconnects.
    for (let i = 0; i < 10; i += 1) ws.emit('message', frame({ action: 'ping' }));

    expect(ws.closeCalls).toEqual([
      { code: WS_RATE_LIMIT_CLOSE_CODE, reason: WS_RATE_LIMIT_CLOSE_REASON },
    ]);
    expect(ws.sent.at(-1)).toMatchObject({
      type: WS_EVENT_TYPES.ERROR,
      code: 'RATE_LIMIT_DISCONNECT',
    });
    expect(manager.clients.has(clientId)).toBe(false);
    expect(manager.clientLastSeqId.has(clientId)).toBe(false);
    expect(manager.subscriptions.has('assets')).toBe(false);
    expect(manager.subscriptions.has('marketplace-status')).toBe(false);
    expect(manager.counters.rateLimitDisconnects).toBe(1);
    expect(manager.getConnectedClientCount()).toBe(0);

    // Frames still in flight after the close are ignored, and the later
    // 'close' event does not double-count or throw.
    ws.emit('message', frame({ action: 'ping' }));
    ws.emit('close');
    expect(ws.closeCalls).toHaveLength(1);
    expect(manager.counters.rateLimitDisconnects).toBe(1);
  });

  test('limits are per connection: a noisy client does not affect a quiet one', () => {
    const noisy = connect();
    const quiet = connect();

    for (let i = 0; i < 20; i += 1) noisy.ws.emit('message', frame({ action: 'ping' }));
    quiet.ws.emit('message', frame({ action: 'subscribe', topic: 'assets' }));

    expect(manager.clients.has(noisy.clientId)).toBe(false);
    expect(manager.clients.has(quiet.clientId)).toBe(true);
    expect(manager.subscriptions.get('assets').has(quiet.clientId)).toBe(true);
    expect(manager.getConnectedClientCount()).toBe(1);
  });
});
