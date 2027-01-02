// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

/**
 * __tests__/timeWindowKeyset.test.js: database timestamps, keyset tie-breaker
 * and query validation for TimeWindowService (issues #1258, #1259).
 *
 * Runs against a real in-memory SQLite table shaped like the
 * time_window_events migration.
 */

import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import express from 'express';
import knex from 'knex';
import request from 'supertest';
import { StrKey } from '@stellar/stellar-sdk';
import {
  QueryValidationError,
  TimeWindowService,
  decodeCursor,
  encodeCursor,
  toIsoTimestamp,
} from '../src/services/timeWindowService.js';
import { createTimeWindowRoutes } from '../src/routes/timeWindows.js';

const contractId = StrKey.encodeContract(Buffer.alloc(32, 7));
const silentLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };

let db;
let service;

async function createTable() {
  await db.schema.createTable('time_window_events', (table) => {
    table.increments('id').primary();
    table.string('event_id').unique().notNullable();
    table.string('event_type').notNullable();
    table.string('contract_id').notNullable();
    table.string('window_id').notNullable();
    table.string('admin_address');
    table.string('buyer_address');
    table.jsonb('details');
    table.timestamps(true, true); // created_at / updated_at DEFAULT now()
    table.index(['contract_id', 'window_id', 'created_at', 'id']);
  });
}

beforeEach(async () => {
  db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  await createTable();
  service = new TimeWindowService(db, silentLogger);
});

afterEach(async () => {
  jest.useRealTimers();
  await db.destroy();
});

afterAll(() => {
  jest.useRealTimers();
});

/**
 * Insert rows whose created_at values look like what skewed writers produce:
 * equal timestamps across many rows, and later ids carrying EARLIER
 * timestamps. event_id is random-looking (not monotonic) on purpose.
 */
async function seedSkewedRows(windowId = 'w1') {
  const stamps = [
    '2026-03-01 10:00:05', // id 1: writer A, clock ahead
    '2026-03-01 10:00:00', // id 2
    '2026-03-01 10:00:00', // id 3
    '2026-03-01 10:00:00', // id 4
    '2026-03-01 09:59:58', // id 5: writer B, clock behind (later id, earlier time)
    '2026-03-01 10:00:00', // id 6
    '2026-03-01 10:00:05', // id 7
    '2026-03-01 09:59:58', // id 8
    '2026-03-01 10:00:00', // id 9
    '2026-03-01 10:00:00', // id 10
    '2026-03-01 10:00:00', // id 11
    '2026-03-01 10:00:00', // id 12
  ];
  const rows = stamps.map((created_at, i) => ({
    event_id: `twe_${((97 * (i + 1)) % 251).toString(16).padStart(4, '0')}${i}`,
    event_type: 'window.purchased',
    contract_id: contractId,
    window_id: windowId,
    details: '{}',
    created_at,
    updated_at: created_at,
  }));
  await db('time_window_events').insert(rows);
  const all = await db('time_window_events').select('id', 'created_at');
  // Expected order: created_at DESC, id DESC.
  return all
    .sort((a, b) => (a.created_at === b.created_at ? b.id - a.id : (a.created_at < b.created_at ? 1 : -1)))
    .map((r) => r.id);
}

async function pageForward(fetchPage, limit) {
  const seen = [];
  const pages = [];
  let after;
  for (let guard = 0; guard < 100; guard += 1) {
    const page = await fetchPage({ limit, after });
    pages.push(page);
    seen.push(...page.data.map((r) => r.id));
    if (!page.pagination.hasNext) break;
    after = page.pagination.nextCursor;
  }
  return { seen, pages };
}

describe('logEvent uses database-generated timestamps (#1259)', () => {
  test('insert SQL never carries created_at, even with a skewed app clock', async () => {
    const realNow = Date.now();
    const inserts = [];
    db.on('query', (q) => {
      if (/^insert/i.test(q.sql)) inserts.push(q.sql);
    });

    // Simulate an app server whose clock is decades ahead.
    jest.useFakeTimers({
      now: new Date('2099-01-01T00:00:00Z'),
      doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate',
        'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
    });

    const a = await service.logEvent({ eventType: 'window.created', contractId, windowId: 1, details: { title: 'A' } });
    const b = await service.logEvent({ eventType: 'window.purchased', contractId, windowId: 1, details: { shares: 2 } });
    jest.useRealTimers();

    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(inserts).toHaveLength(2);
    for (const sql of inserts) expect(sql).not.toMatch(/created_at/);

    for (const row of [a, b]) {
      const iso = toIsoTimestamp(row.created_at);
      expect(iso).not.toBeNull();
      expect(iso.startsWith('2099')).toBe(false);
      expect(Math.abs(new Date(iso).getTime() - realNow)).toBeLessThan(5 * 60 * 1000);
    }
  });
});

describe('keyset pagination with a monotonic tie-breaker (#1259)', () => {
  test('forward paging over skewed / duplicate timestamps returns every row exactly once', async () => {
    const expected = await seedSkewedRows();

    for (const limit of [1, 2, 3, 5, 12, 50]) {
      const { seen } = await pageForward(
        (opts) => service.getWindowEventsCursor(contractId, 'w1', opts),
        limit,
      );
      expect(new Set(seen).size).toBe(seen.length); // no duplicates
      expect(seen).toEqual(expected); // nothing skipped, stable order
    }
  });

  test('backward paging with before cursors mirrors forward paging', async () => {
    const expected = await seedSkewedRows();
    const { pages } = await pageForward((opts) => service.getWindowEventsCursor(contractId, 'w1', opts), 3);

    const last = pages[pages.length - 1];
    const back = [...last.data.map((r) => r.id)];
    let before = last.pagination.prevCursor;
    while (before) {
      const page = await service.getWindowEventsCursor(contractId, 'w1', { limit: 3, before });
      back.unshift(...page.data.map((r) => r.id));
      before = page.pagination.hasPrev ? page.pagination.prevCursor : undefined;
    }
    expect(back).toEqual(expected);
  });

  test('rows written mid-pagination by a writer with a skewed clock are not duplicated', async () => {
    const expected = await seedSkewedRows();
    const first = await service.getWindowEventsCursor(contractId, 'w1', { limit: 4 });

    // A new event lands between page reads, stamped "ahead" of everything.
    await db('time_window_events').insert({
      event_id: 'twe_ffff99',
      event_type: 'window.purchased',
      contract_id: contractId,
      window_id: 'w1',
      details: '{}',
      created_at: '2026-03-01 11:00:00',
      updated_at: '2026-03-01 11:00:00',
    });

    const rest = await pageForward(
      (opts) => service.getWindowEventsCursor(contractId, 'w1', { ...opts, after: opts.after ?? first.pagination.nextCursor }),
      4,
    );
    const seen = [...first.data.map((r) => r.id), ...rest.seen];
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toEqual(expected);
  });

  test('cursors encode the identity column, not the random event_id', async () => {
    await seedSkewedRows();
    const page = await service.getWindowEventsCursor(contractId, 'w1', { limit: 2 });
    const decoded = decodeCursor(page.pagination.nextCursor, 'after');
    expect(decoded.id).toBe(page.data[1].id);
    expect(decoded.t).toBe(toIsoTimestamp(page.data[1].created_at));
  });

  test('legacy "<event_id>:<iso>" cursors still work', async () => {
    const expected = await seedSkewedRows();
    const anchor = await db('time_window_events').where('id', expected[2]).first();
    const legacy = Buffer.from(`${anchor.event_id}:2026-03-01T10:00:00.000Z`).toString('base64url');

    const page = await service.getWindowEventsCursor(contractId, 'w1', { limit: 50, after: legacy });
    expect(page.data.map((r) => r.id)).toEqual(expected.slice(3));
  });

  test('asset-wide cursor pagination uses the same ordering', async () => {
    const expected = await seedSkewedRows();
    const { seen } = await pageForward((opts) => service.getAssetWindowEventsCursor(contractId, opts), 5);
    expect(seen).toEqual(expected);
  });

  test('encode/decode round trip', () => {
    const cursor = encodeCursor({ id: 42, created_at: '2026-03-01 10:00:00' });
    expect(decodeCursor(cursor, 'after')).toEqual({ id: 42, t: '2026-03-01T10:00:00.000Z' });
  });
});

describe('query validation in the service (#1258)', () => {
  test.each([
    ['garbage cursor', { after: 'not-a-cursor!!' }],
    ['cursor with a bad id', { after: Buffer.from(JSON.stringify({ v: 2, id: -1 })).toString('base64url') }],
    ['legacy cursor for a missing event', { after: Buffer.from('twe_dead:2026-01-01T00:00:00Z').toString('base64url') }],
    ['both after and before', { after: encodeCursor({ id: 1, created_at: '2026-01-01 00:00:00' }), before: encodeCursor({ id: 2, created_at: '2026-01-01 00:00:00' }) }],
    ['non-numeric limit', { limit: 'abc' }],
  ])('%s -> QueryValidationError', async (_label, opts) => {
    await expect(service.getWindowEventsCursor(contractId, 'w1', opts)).rejects.toBeInstanceOf(QueryValidationError);
  });

  test.each([
    ['malformed from', { from: 'last tuesday' }],
    ['inverted range', { from: '2026-03-02', to: '2026-03-01' }],
    ['oversized range', { from: '2020-01-01', to: '2026-01-01' }],
  ])('%s -> QueryValidationError before any query runs', async (_label, opts) => {
    const queries = [];
    db.on('query', (q) => queries.push(q.sql));
    await expect(service.getAssetWindowEventsCursor(contractId, opts)).rejects.toBeInstanceOf(QueryValidationError);
    await expect(service.getAssetWindowEvents(contractId, opts)).rejects.toBeInstanceOf(QueryValidationError);
    expect(queries).toHaveLength(0);
  });
});

describe('time window event routes return 400 for invalid queries (#1258)', () => {
  const buildApp = (svc) => {
    const app = express();
    app.use(express.json());
    app.use('/time-windows', createTimeWindowRoutes(svc, silentLogger, (req, res, next) => next()));
    return app;
  };

  test.each([
    ['malformed from', '?from=yesterday', 'invalid_timestamp', 'from'],
    ['malformed to', '?to=2026-13-40', 'invalid_timestamp', 'to'],
    ['time without zone', '?from=2026-01-01T10:00:00', 'invalid_timestamp', 'from'],
    ['inverted range', '?from=2026-03-02T00:00:00Z&to=2026-03-01T00:00:00Z', 'inverted_range', 'from'],
    ['oversized range', '?from=2020-01-01&to=2026-01-01', 'range_too_large', 'to'],
    ['repeated parameter', '?from=2026-01-01&from=2026-01-02', 'duplicate_parameter', 'from'],
    ['bad limit', '?limit=lots', 'invalid_limit', 'limit'],
    ['bad cursor', '?after=%%%', 'invalid_cursor', 'after'],
  ])('%s', async (_label, qs, code, field) => {
    const res = await request(buildApp(service)).get(`/time-windows/${contractId}/events${qs}`);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code, field });
    expect(typeof res.body.error).toBe('string');
  });

  test('per-window events route rejects a bad cursor with 400', async () => {
    const res = await request(buildApp(service)).get(`/time-windows/${contractId}/w1/events?before=nope`);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_cursor');
  });

  test.each([
    ['from equal to to', '?from=2026-03-01T10:00:00Z&to=2026-03-01T10:00:00Z'],
    ['exactly the maximum span', '?from=2026-01-01T00:00:00Z&to=2027-01-02T00:00:00Z'],
    ['only from', '?from=2026-03-01'],
    ['offset timezone', '?from=2026-03-01T00:00:00%2B02:00&to=2026-03-02T00:00:00-01:00'],
  ])('valid boundary query: %s -> 200', async (_label, qs) => {
    await seedSkewedRows();
    const res = await request(buildApp(service)).get(`/time-windows/${contractId}/events${qs}`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.data)).toBe(true);
  });

  test('genuine database failures are still 500 and not leaked', async () => {
    const failing = { getAssetWindowEventsCursor: async () => { throw new Error('relation "x" does not exist'); } };
    const res = await request(buildApp(failing)).get(`/time-windows/${contractId}/events`);
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(/relation/);
  });
});
