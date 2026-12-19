// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

/**
 * __tests__/websocketHeartbeat.test.js — Server-side protocol ping/pong
 * heartbeat and the connected-client metric (issue #1249).
 *
 * Verifies that sockets which stop answering pings are terminated and removed
 * from every client/topic set, that responsive sockets survive, and that the
 * Prometheus gauge/counters track the live state.
 */

import { EventEmitter } from 'node:events';
import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { WebSocketManager, wsManager, DEFAULT_WS_HEARTBEAT_INTERVAL_MS } from '../websocket.js';
import { register } from '../src/services/metricsService.js';

/** Mock `ws` socket that answers pings only while `responsive` is true. */
class MockSocket extends EventEmitter {
  constructor({ responsive = true } = {}) {
    super();
    this.readyState = 1;
    this.responsive = responsive;
    this.pings = 0;
    this.terminated = false;
    this.sent = [];
  }

  send(payload) {
    this.sent.push(JSON.parse(payload));
  }

  ping() {
    this.pings += 1;
    if (this.responsive) {
      // Real `ws` delivers the pong asynchronously; synchronous is fine here
      // because the manager only reads isAlive on the next tick.
      this.emit('pong');
    }
  }

  terminate() {
    this.terminated = true;
    this.readyState = 3;
  }

  close() {
    this.readyState = 3;
  }
}

const frame = (obj) => Buffer.from(JSON.stringify(obj));

function connect(manager, opts) {
  const ws = new MockSocket(opts);
  const clientId = manager.registerConnection(ws);
  return { ws, clientId };
}

describe('WebSocket heartbeat (issue #1249)', () => {
  let manager;

  beforeEach(() => {
    manager = new WebSocketManager({
      heartbeatIntervalMs: 1_000,
      rateLimit: { enabled: false },
    });
  });

  afterEach(() => {
    manager.stopHeartbeat();
  });

  test('defaults to a 30s heartbeat interval', () => {
    expect(DEFAULT_WS_HEARTBEAT_INTERVAL_MS).toBe(30_000);
  });

  test('pings every client and keeps responsive ones', () => {
    const a = connect(manager);
    const b = connect(manager);

    for (let i = 0; i < 5; i += 1) {
      expect(manager.runHeartbeat()).toEqual([]);
    }

    expect(a.ws.pings).toBe(5);
    expect(b.ws.pings).toBe(5);
    expect(manager.getConnectedClientCount()).toBe(2);
    expect(a.ws.terminated).toBe(false);
  });

  test('a half-open socket is terminated after one missed heartbeat window', () => {
    const alive = connect(manager);
    const dead = connect(manager, { responsive: false });

    // Tick 1: both are pinged; the dead one never pongs.
    expect(manager.runHeartbeat()).toEqual([]);
    expect(dead.ws.terminated).toBe(false);

    // Tick 2: the dead one missed the window.
    expect(manager.runHeartbeat()).toEqual([dead.clientId]);
    expect(dead.ws.terminated).toBe(true);
    expect(alive.ws.terminated).toBe(false);
    expect(manager.counters.heartbeatTerminations).toBe(1);
  });

  test('terminated sockets are removed from every client and topic set', () => {
    const alive = connect(manager);
    const dead = connect(manager, { responsive: false });

    for (const c of [alive, dead]) {
      c.ws.emit('message', frame({ action: 'subscribe', topic: 'assets' }));
    }
    dead.ws.emit('message', frame({ action: 'subscribe', topic: 'asset:CDEAD' }));

    // The subscribe frames marked both alive. Tick 1 pings them (the dead
    // one never pongs); tick 2 reaps it.
    manager.runHeartbeat();
    manager.runHeartbeat();

    expect(manager.clients.has(dead.clientId)).toBe(false);
    expect(manager.clientLastSeqId.has(dead.clientId)).toBe(false);
    expect(manager.subscriptions.get('assets').has(dead.clientId)).toBe(false);
    expect(manager.subscriptions.get('assets').has(alive.clientId)).toBe(true);
    // A topic only the dead client held is deleted outright.
    expect(manager.subscriptions.has('asset:CDEAD')).toBe(false);
    expect(manager.getStats()).toMatchObject({
      connectedClients: 1,
      activeTopics: 1,
      totalSubscriptions: 1,
      heartbeatTerminations: 1,
    });

    // The socket's own 'close' event arriving later is harmless.
    dead.ws.emit('close');
    expect(manager.getConnectedClientCount()).toBe(1);
  });

  test('any inbound frame counts as proof of life', () => {
    const quietPonger = connect(manager, { responsive: false });

    manager.runHeartbeat();
    quietPonger.ws.emit('message', frame({ action: 'ping' })); // app-level ping
    expect(manager.runHeartbeat()).toEqual([]);
    expect(manager.clients.has(quietPonger.clientId)).toBe(true);
  });

  test('a socket whose ping() throws is reaped immediately', () => {
    const broken = connect(manager);
    broken.ws.ping = () => {
      throw new Error('socket hang up');
    };

    expect(manager.runHeartbeat()).toEqual([broken.clientId]);
    expect(manager.getConnectedClientCount()).toBe(0);
  });

  test('startHeartbeat drives sweeps on the interval and stopHeartbeat ends them', () => {
    jest.useFakeTimers();
    try {
      const dead = connect(manager, { responsive: false });
      manager.startHeartbeat(1_000);
      manager.startHeartbeat(1_000); // idempotent

      jest.advanceTimersByTime(1_000);
      expect(dead.ws.pings).toBe(1);
      expect(manager.clients.has(dead.clientId)).toBe(true);

      jest.advanceTimersByTime(1_000);
      expect(dead.ws.terminated).toBe(true);
      expect(manager.clients.has(dead.clientId)).toBe(false);

      const later = connect(manager, { responsive: false });
      manager.stopHeartbeat();
      jest.advanceTimersByTime(10_000);
      expect(later.ws.pings).toBe(0);
      expect(manager.heartbeatTimer).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  test('close() stops the heartbeat', async () => {
    manager.startHeartbeat(1_000);
    await manager.close();
    expect(manager.heartbeatTimer).toBeNull();
  });
});

describe('WebSocket metrics (issue #1249)', () => {
  const originalClients = wsManager.clients;
  const originalCounters = { ...wsManager.counters };

  afterEach(() => {
    wsManager.stopHeartbeat();
    wsManager.clients = originalClients;
    Object.assign(wsManager.counters, originalCounters);
  });

  async function metricValue(name) {
    const metric = await register.getSingleMetric(name).get();
    return metric.values.reduce((sum, v) => sum + v.value, 0);
  }

  test('websocket_active_connections tracks the live count through heartbeat reaping', async () => {
    wsManager.clients = new Map();
    const alive = connect(wsManager);
    connect(wsManager, { responsive: false });
    connect(wsManager, { responsive: false });

    expect(await metricValue('websocket_active_connections')).toBe(3);

    wsManager.runHeartbeat();
    wsManager.runHeartbeat();

    expect(wsManager.clients.has(alive.clientId)).toBe(true);
    expect(await metricValue('websocket_active_connections')).toBe(1);
  });

  test('heartbeat and rate-limit counters are exported and only move forward', async () => {
    const before = await metricValue('websocket_heartbeat_terminations_total');

    wsManager.counters.heartbeatTerminations += 2;
    wsManager.counters.rateLimitedFrames += 5;
    wsManager.counters.rateLimitDisconnects += 1;

    expect(await metricValue('websocket_heartbeat_terminations_total')).toBe(before + 2);
    expect(await metricValue('websocket_rate_limited_frames_total')).toBeGreaterThanOrEqual(5);
    expect(await metricValue('websocket_rate_limit_disconnects_total')).toBeGreaterThanOrEqual(1);

    // A second scrape with no change does not double-count.
    expect(await metricValue('websocket_heartbeat_terminations_total')).toBe(before + 2);

    const text = await register.metrics();
    expect(text).toContain('websocket_heartbeat_terminations_total');
    expect(text).toContain('websocket_rate_limited_frames_total');
    expect(text).toContain('websocket_rate_limit_disconnects_total');
  });
});
