// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

/**
 * src/services/timeWindowService.js — Time-locked purchase window event logging & analytics
 *
 * Handles:
 * - Logging time window lifecycle events (created, updated, cancelled, bought, expired)
 * - Querying time window analytics (volume, participation, utilization)
 * - Time window governance tracking (who performed what action, when)
 *
 * Timestamps & ordering (issue #1259):
 * - `created_at` is set by the database (`DEFAULT now()` / `knex.fn.now()`),
 *   never by the application, so events written by app instances whose clocks
 *   disagree still share one clock.
 * - Keyset pagination orders by (created_at, id). `id` is the table's
 *   identity column: unique and monotonically allocated, so rows with equal
 *   timestamps (a whole transaction shares one `now()`) are neither skipped
 *   nor repeated across pages.
 * - The cursor carries the row `id`; the comparison reads that row's exact
 *   `created_at` back from the database, so microsecond precision is never
 *   lost to a millisecond JavaScript Date round trip.
 *
 * Query validation (issue #1258): `from` / `to`, `limit` and cursors are
 * validated up front; bad input throws QueryValidationError (HTTP 400).
 */

import { randomUUID } from 'crypto';
import { QueryValidationError, validateDateRange, validateLimit } from '../validators/dateRangeValidator.js';

export { QueryValidationError };

const TABLE = 'time_window_events';
const MAX_CURSOR_LENGTH = 512;

/**
 * Normalise a created_at value from either driver to an ISO-8601 string.
 * pg returns Date objects; better-sqlite3 returns "YYYY-MM-DD HH:MM:SS" (UTC).
 */
export function toIsoTimestamp(value) {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number') return new Date(value).toISOString();
  if (typeof value === 'string') {
    const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/.test(value);
    const date = new Date(hasZone ? value.replace(' ', 'T') : `${value.replace(' ', 'T')}Z`);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  return null;
}

/** Encode an opaque keyset cursor for a row. */
export function encodeCursor(row) {
  return Buffer.from(JSON.stringify({ v: 2, id: Number(row.id), t: toIsoTimestamp(row.created_at) })).toString('base64url');
}

/**
 * Decode a cursor.
 *
 * Returns `{ id, t }` for v2 cursors, or `{ legacyEventId }` for the old
 * `<event_id>:<iso>` format (still accepted so links already handed out keep
 * working; it is resolved to an id by looking the event up).
 *
 * @throws {QueryValidationError}
 */
export function decodeCursor(cursor, field) {
  const invalid = () => new QueryValidationError(`"${field}" is not a valid pagination cursor`, { field, code: 'invalid_cursor' });
  if (typeof cursor !== 'string' || cursor.length === 0 || cursor.length > MAX_CURSOR_LENGTH) throw invalid();

  let text;
  try {
    text = Buffer.from(cursor, 'base64url').toString('utf-8');
  } catch {
    throw invalid();
  }

  if (text.startsWith('{')) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw invalid();
    }
    if (!parsed || parsed.v !== 2 || !Number.isSafeInteger(parsed.id) || parsed.id < 1) throw invalid();
    const t = parsed.t == null ? null : toIsoTimestamp(parsed.t);
    return { id: parsed.id, t };
  }

  // Legacy "<event_id>:<created_at ISO>". The old decoder split on every ":",
  // which truncated the timestamp to its hour; only the event id is used now.
  const sep = text.indexOf(':');
  const legacyEventId = sep > 0 ? text.slice(0, sep) : '';
  if (!/^twe_[0-9a-f]{1,40}$/i.test(legacyEventId)) throw invalid();
  return { legacyEventId };
}

/** Time window event types */
export const TIME_WINDOW_EVENTS = {
  CREATED: 'window.created',
  UPDATED: 'window.updated',
  CANCELLED: 'window.cancelled',
  PURCHASED: 'window.purchased',
  EXPIRED: 'window.expired',
  RECURRING_STARTED: 'window.recurring.started',
};

/**
 * Time Window Service
 */
export class TimeWindowService {
  constructor(db, logger) {
    this.db = db;
    this.logger = logger || console;
  }

  /**
   * Log a time window event
   *
   * @param {Object} data
   * @param {string} data.eventType - One of TIME_WINDOW_EVENTS
   * @param {string} data.contractId - RWA contract ID
   * @param {string|number} data.windowId - Time window identifier
   * @param {string} [data.adminAddress] - Admin who performed the action
   * @param {string} [data.buyerAddress] - Buyer (for purchase events)
   * @param {Object} [data.details] - Event-specific details
   * @returns {Promise<Object>} Created event record
   */
  async logEvent(data) {
    try {
      const [event] = await this.db('time_window_events').insert({
        event_id: `twe_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
        event_type: data.eventType,
        contract_id: data.contractId,
        window_id: String(data.windowId),
        admin_address: data.adminAddress || null,
        buyer_address: data.buyerAddress || null,
        // Serialised explicitly: node-postgres does the same for jsonb, and
        // SQLite (dev/test) cannot bind a plain object.
        details: JSON.stringify(data.details || {}),
        // created_at / updated_at are deliberately omitted: the column
        // defaults (now()) apply, so the database clock is the only clock.
      }).returning('*');

      this.logger.info({
        eventId: event.event_id,
        eventType: data.eventType,
        contractId: data.contractId,
        windowId: data.windowId,
      }, 'Time window event logged');

      return event;
    } catch (error) {
      this.logger.error({ error: error.message, data }, 'Failed to log time window event');
      return null;
    }
  }

  /**
   * Get events for a specific time window
   *
   * @param {string} contractId
   * @param {string|number} windowId
   * @param {Object} [options]
   * @param {number} [options.limit=50]
   * @param {number} [options.offset=0]
   * @returns {Promise<Object[]>}
   */
  async getWindowEvents(contractId, windowId, options = {}) {
    const { limit = 50, offset = 0 } = options;

    return this.db('time_window_events')
      .where('contract_id', contractId)
      .where('window_id', String(windowId))
      .orderBy([{ column: 'created_at', order: 'desc' }, { column: 'id', order: 'desc' }])
      .limit(limit)
      .offset(offset);
  }

  /**
   * Get all events for an asset's time windows
   *
   * @param {string} contractId
   * @param {Object} [options]
   * @param {string} [options.eventType] - Filter by event type
   * @param {string} [options.from] - Start date ISO string
   * @param {string} [options.to] - End date ISO string
   * @param {number} [options.limit=100]
   * @param {number} [options.offset=0]
   * @returns {Promise<Object[]>}
   */
  async getAssetWindowEvents(contractId, options = {}) {
    const { eventType, limit = 100, offset = 0 } = options;
    const range = validateDateRange({ from: options.from, to: options.to });

    let query = this.db(TABLE)
      .where('contract_id', contractId);

    if (eventType) {
      query = query.where('event_type', eventType);
    }
    query = this._applyRange(query, range);

    return query
      .orderBy([{ column: 'created_at', order: 'desc' }, { column: 'id', order: 'desc' }])
      .limit(limit)
      .offset(offset);
  }

  /**
   * Compute analytics for a specific time window
   *
   * @param {string} contractId
   * @param {string|number} windowId
   * @returns {Promise<Object>}
   */
  async getWindowAnalytics(contractId, windowId) {
    const purchaseEvents = await this.db('time_window_events')
      .where('contract_id', contractId)
      .where('window_id', String(windowId))
      .where('event_type', TIME_WINDOW_EVENTS.PURCHASED);

    const totalPurchases = purchaseEvents.length;
    const uniqueBuyers = new Set(purchaseEvents.map(e => e.buyer_address).filter(Boolean)).size;
    const totalSharesSold = purchaseEvents.reduce((sum, e) => {
      const shares = e.details?.shares || 0;
      return sum + shares;
    }, 0);
    const totalVolume = purchaseEvents.reduce((sum, e) => {
      const amount = e.details?.totalAmount || 0;
      return sum + amount;
    }, 0);

    const averageSharesPerBuyer = uniqueBuyers > 0 ? totalSharesSold / uniqueBuyers : 0;
    const averageVolumePerPurchase = totalPurchases > 0 ? totalVolume / totalPurchases : 0;

    return {
      contractId,
      windowId,
      totalPurchases,
      uniqueBuyers,
      totalSharesSold,
      totalVolume,
      averageSharesPerBuyer: Math.round(averageSharesPerBuyer * 100) / 100,
      averageVolumePerPurchase: Math.round(averageVolumePerPurchase * 100) / 100,
    };
  }

  /**
   * Compute aggregate analytics across all time windows for an asset
   *
   * @param {string} contractId
   * @returns {Promise<Object>}
   */
  async getAssetTimeWindowAnalytics(contractId) {
    const allEvents = await this.db('time_window_events')
      .where('contract_id', contractId)
      .orderBy('created_at', 'asc');

    const purchaseEvents = allEvents.filter(e => e.event_type === TIME_WINDOW_EVENTS.PURCHASED);
    const createdEvents = allEvents.filter(e => e.event_type === TIME_WINDOW_EVENTS.CREATED);
    const cancelledEvents = allEvents.filter(e => e.event_type === TIME_WINDOW_EVENTS.CANCELLED);

    const totalWindows = createdEvents.length;
    const cancelledWindows = cancelledEvents.length;
    const activeWindows = totalWindows - cancelledWindows;

    const totalPurchases = purchaseEvents.length;
    const uniqueBuyers = new Set(purchaseEvents.map(e => e.buyer_address).filter(Boolean)).size;
    const totalSharesSold = purchaseEvents.reduce((sum, e) => sum + (e.details?.shares || 0), 0);
    const totalVolume = purchaseEvents.reduce((sum, e) => sum + (e.details?.totalAmount || 0), 0);

    const uniqueWindowIds = new Set(allEvents.map(e => e.window_id));
    const windowsWithPurchases = new Set(purchaseEvents.map(e => e.window_id));

    return {
      contractId,
      totalWindows,
      activeWindows,
      cancelledWindows,
      totalPurchases,
      uniqueBuyers,
      totalSharesSold,
      totalVolume,
      windowsUtilizationRate: totalWindows > 0
        ? Math.round((windowsWithPurchases.size / totalWindows) * 100)
        : 0,
      averagePurchasesPerWindow: totalWindows > 0
        ? Math.round((totalPurchases / totalWindows) * 100) / 100
        : 0,
    };
  }

  /**
   * Get time window usage trends over time
   *
   * @param {string} contractId
   * @param {Object} [options]
   * @param {number} [options.days=30]
   * @returns {Promise<Object[]>}
   */
  async getWindowTrends(contractId, options = {}) {
    const { days = 30 } = options;
    const fromDate = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    const events = await this.db('time_window_events')
      .where('contract_id', contractId)
      .where('created_at', '>=', fromDate)
      .orderBy('created_at', 'asc');

    const dailyMap = {};
    for (const event of events) {
      const iso = toIsoTimestamp(event.created_at);
      if (!iso) continue;
      const date = iso.slice(0, 10);
      if (!dailyMap[date]) {
        dailyMap[date] = { date, purchases: 0, sharesSold: 0, volume: 0, events: 0 };
      }
      dailyMap[date].events += 1;
      if (event.event_type === TIME_WINDOW_EVENTS.PURCHASED) {
        dailyMap[date].purchases += 1;
        dailyMap[date].sharesSold += event.details?.shares || 0;
        dailyMap[date].volume += event.details?.totalAmount || 0;
      }
    }

    return Object.values(dailyMap);
  }

  /**
   * Bind a validated date range. Dates are bound as ISO strings, which both
   * PostgreSQL (timestamptz) and SQLite compare correctly.
   */
  _applyRange(query, { from, to }) {
    let q = query;
    if (from) q = q.where('created_at', '>=', from.toISOString());
    if (to) q = q.where('created_at', '<=', to.toISOString());
    return q;
  }

  /**
   * Resolve a decoded cursor to the (id, fallback timestamp) pair used in the
   * keyset comparison. Legacy cursors are looked up by event_id.
   */
  async _resolveCursor(decoded, field) {
    if (decoded.legacyEventId) {
      const row = await this.db(TABLE).select('id', 'created_at').where('event_id', decoded.legacyEventId).first();
      if (!row) {
        throw new QueryValidationError(`"${field}" refers to an event that no longer exists`, { field, code: 'invalid_cursor' });
      }
      return { id: Number(row.id), t: toIsoTimestamp(row.created_at) };
    }
    return decoded;
  }

  /**
   * Shared keyset pagination over (created_at, id), newest first.
   *
   * The comparison uses the cursor row's own created_at, read inside the same
   * statement, so no timestamp ever round-trips through a millisecond Date.
   * If that row was removed, the timestamp embedded in the cursor is used.
   *
   * @param {Function} applyFilters - (query) => query, adds the WHERE filters
   * @param {Object} options - { limit, after, before }
   */
  async _keysetPage(applyFilters, { limit, after, before }) {
    if (after && before) {
      throw new QueryValidationError('Use either "after" or "before", not both', { field: 'before', code: 'invalid_cursor' });
    }

    const countRow = await applyFilters(this.db(TABLE)).count('* as total').first();
    const totalCount = Number.parseInt(countRow?.total ?? 0, 10) || 0;

    let query = applyFilters(this.db(TABLE));

    const cursorField = after ? 'after' : before ? 'before' : null;
    if (cursorField) {
      const cursor = await this._resolveCursor(decodeCursor(after || before, cursorField), cursorField);
      const op = after ? '<' : '>';
      query = query.whereRaw(
        `(created_at, id) ${op} (COALESCE((SELECT c.created_at FROM ${TABLE} c WHERE c.id = ?), ?), ?)`,
        [cursor.id, cursor.t, cursor.id],
      );
    }

    const orderDir = before ? 'asc' : 'desc';
    const events = await query
      .orderBy([{ column: 'created_at', order: orderDir }, { column: 'id', order: orderDir }])
      .limit(limit + 1);

    const hasMore = events.length > limit;
    if (hasMore) events.pop();

    if (before) events.reverse();

    const data = events;
    const hasNext = after ? hasMore : (!before && hasMore);
    const hasPrev = before ? hasMore : Boolean(after);

    const pagination = {
      limit,
      total: totalCount,
      hasNext,
      hasPrev,
    };

    // A "before" page always has a next page: the rows it was paged back from.
    if ((hasNext || before) && data.length > 0) {
      pagination.hasNext = true;
      pagination.nextCursor = encodeCursor(data[data.length - 1]);
    }

    if (pagination.hasPrev && data.length > 0) {
      pagination.prevCursor = encodeCursor(data[0]);
    }

    return { data, pagination };
  }

  /**
   * Get events for a time window using cursor-based pagination
   *
   * @param {string} contractId
   * @param {string|number} windowId
   * @param {Object} [options]
   * @param {number} [options.limit=50]
   * @param {string} [options.after] - Cursor for forward pagination
   * @param {string} [options.before] - Cursor for backward pagination
   * @returns {Promise<{data: Object[], pagination: Object}>}
   * @throws {QueryValidationError} on an invalid limit or cursor
   */
  async getWindowEventsCursor(contractId, windowId, options = {}) {
    const limit = validateLimit(options.limit, { defaultValue: 50 });
    const applyFilters = (q) => q
      .where('contract_id', contractId)
      .where('window_id', String(windowId));

    return this._keysetPage(applyFilters, { limit, after: options.after, before: options.before });
  }

  /**
   * Get all events for an asset's time windows using cursor-based pagination
   *
   * @param {string} contractId
   * @param {Object} [options]
   * @param {string} [options.eventType] - Filter by event type
   * @param {string} [options.from] - Start date ISO string
   * @param {string} [options.to] - End date ISO string
   * @param {number} [options.limit=100]
   * @param {string} [options.after] - Cursor for forward pagination
   * @param {string} [options.before] - Cursor for backward pagination
   * @returns {Promise<{data: Object[], pagination: Object}>}
   * @throws {QueryValidationError} on an invalid range, limit or cursor
   */
  async getAssetWindowEventsCursor(contractId, options = {}) {
    const { eventType } = options;
    const range = validateDateRange({ from: options.from, to: options.to });
    const limit = validateLimit(options.limit, { defaultValue: 100 });

    const applyFilters = (q) => {
      let query = q.where('contract_id', contractId);
      if (eventType) query = query.where('event_type', eventType);
      return this._applyRange(query, range);
    };

    return this._keysetPage(applyFilters, { limit, after: options.after, before: options.before });
  }

  /**
   * Factory function
   * @param {import('knex').Knex} db
   * @param {Object} logger
   * @returns {TimeWindowService}
   */
  static create(db, logger) {
    return new TimeWindowService(db, logger);
  }
}

export function createTimeWindowService(db, logger) {
  return new TimeWindowService(db, logger);
}
