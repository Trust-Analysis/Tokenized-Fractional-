// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

/**
 * src/services/transactionService.js — Purchase transaction tracking
 *
 * Handles:
 * - Recording share purchases
 * - Tracking user activity
 * - Computing daily analytics
 */

import { randomUUID } from 'crypto';
import { recordPurchaseMetric } from './metricsService.js';
import { reportBackgroundFailure } from '../utils/backgroundTask.js';

/**
 * Transaction Service
 */
export class TransactionService {
  constructor(db, logger) {
    this.db = db;
    this.logger = logger || console;
  }

  /**
   * Record a share purchase transaction
   *
   * @param {Object} data Purchase data
   * @param {string} data.contractId - RWA contract ID
   * @param {string} data.buyerAddress - Buyer's Stellar wallet address
   * @param {number} data.sharesPurchased - Number of shares purchased
   * @param {number} data.pricePerShare - Price per share
   * @param {number} data.totalAmount - Total amount paid
   * @param {string} data.paymentToken - Token used for payment
   * @param {string} [data.blockchainHash] - Soroban transaction hash
   * @param {Object} [data.metadata] - Additional metadata
   * @returns {Promise<Object>} Created transaction
   */
  async recordPurchase(data) {
    try {
      const transactionId = `tx_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
      const eventIndex = data.eventIndex || 0;
      
      // Redis duplicate check
      let redisCache = null;
      try {
        const { REDIS_URL } = await import('../config.js');
        const Redis = (await import('ioredis')).default;
        if (REDIS_URL && !this._redisClient) {
          this._redisClient = new Redis(REDIS_URL, { lazyConnect: true });
          try {
            await this._redisClient.connect();
          } catch (connectError) {
            // Redis is only a fast-path duplicate filter; the ON CONFLICT DO
            // NOTHING insert below is the real idempotency guarantee, so the
            // purchase proceeds. Drop the client so the next call retries.
            reportBackgroundFailure('transaction.redisConnect', connectError, { log: this.logger });
            this._redisClient.disconnect();
            this._redisClient = null;
          }
        }
        redisCache = this._redisClient;
      } catch (setupError) {
        // Same fallback as above when ioredis or the config cannot be loaded.
        reportBackgroundFailure('transaction.redisSetup', setupError, { log: this.logger });
        redisCache = null;
      }

      if (redisCache && data.blockchainHash) {
         const cacheKey = `processed_tx:${data.blockchainHash}:${eventIndex}`;
         const setnxRes = await redisCache.setnx(cacheKey, '1');
         if (setnxRes === 0) {
           this.logger.info({ blockchainHash: data.blockchainHash }, 'Duplicate transaction ignored by Redis cache');
           return null;
         }
         await redisCache.expire(cacheKey, 86400); // 24 hours
      }

      // Insert transaction with idempotent ON CONFLICT DO NOTHING
      const insertData = {
        transaction_id: transactionId,
        contract_id: data.contractId,
        buyer_address: data.buyerAddress,
        shares_purchased: data.sharesPurchased,
        price_per_share: data.pricePerShare,
        total_amount: data.totalAmount,
        payment_token: data.paymentToken,
        status: 'completed',
        blockchain_hash: data.blockchainHash || null,
        event_index: eventIndex,
        metadata: data.metadata || {},
        created_at: new Date(),
      };

      const query = this.db('transactions').insert(insertData);
      let transaction;
      
      if (data.blockchainHash) {
        const result = await query.onConflict(['blockchain_hash', 'event_index']).ignore().returning('*');
        if (result.length === 0) {
          this.logger.info({ blockchainHash: data.blockchainHash }, 'Duplicate transaction ignored by DB');
          return null; // DB conflict caught it
        }
        transaction = result[0];
      } else {
        const result = await query.returning('*');
        transaction = result[0];
      }

      // Update or create user activity
      const existingUser = await this.db('user_activity')
        .where('wallet_address', data.buyerAddress)
        .first();

      if (existingUser) {
        await this.db('user_activity')
          .where('wallet_address', data.buyerAddress)
          .update({
            total_purchases: this.db.raw('total_purchases + 1'),
            total_spent: this.db.raw('total_spent + ?', [data.totalAmount]),
            shares_owned: this.db.raw('shares_owned + ?', [data.sharesPurchased]),
            last_purchase_at: new Date(),
            updated_at: new Date(),
          });
      } else {
        await this.db('user_activity').insert({
          wallet_address: data.buyerAddress,
          total_purchases: 1,
          total_spent: data.totalAmount,
          shares_owned: data.sharesPurchased,
          last_purchase_at: new Date(),
          first_seen_at: new Date(),
          created_at: new Date(),
          updated_at: new Date(),
        });
      }

      this.logger.info({
        transactionId,
        contractId: data.contractId,
        buyerAddress: data.buyerAddress,
        sharesPurchased: data.sharesPurchased,
      }, 'Purchase recorded');

      recordPurchaseMetric({
        status: 'completed',
        contractId: data.contractId,
        sharesPurchased: data.sharesPurchased,
        totalAmount: data.totalAmount,
      });

      return transaction;
    } catch (error) {
      recordPurchaseMetric({ status: 'failed' });
      this.logger.error({ error: error.message, data }, 'Failed to record purchase');
      throw new Error(`Failed to record purchase: ${error.message}`);
    }
  }

  /**
   * Get transaction by ID (supports transaction_id string or database integer id)
   */
  async getTransaction(transactionId) {
    return this.getTransactionById(transactionId);
  }

  /**
   * Get transaction by either transaction_id string or primary key id
   */
  async getTransactionById(transactionId) {
    return this.db('transactions')
      .where('transaction_id', transactionId)
      .orWhere('id', transactionId)
      .first();
  }

  /**
   * Issue #912: Place a legal hold on a transaction
   * @param {string|number} transactionId
   * @param {Object} options
   * @returns {Promise<Object>}
   */
  async placeLegalHold(transactionId, options = {}) {
    const { reason = 'Active investigation or dispute', placedBy = 'admin' } = options;
    const tx = await this.getTransactionById(transactionId);
    if (!tx) {
      throw new Error(`Transaction ${transactionId} not found`);
    }

    await this.db('transactions')
      .where('id', tx.id)
      .update({
        legal_hold: true,
        legal_hold_reason: reason,
        legal_hold_placed_at: new Date(),
        legal_hold_placed_by: placedBy,
        updated_at: new Date(),
      });

    this.logger.info({ transactionId: tx.transaction_id, reason, placedBy }, 'Legal hold placed on transaction');
    return this.getTransactionById(tx.id);
  }

  /**
   * Issue #912: Release a legal hold on a transaction
   * @param {string|number} transactionId
   * @param {Object} options
   * @returns {Promise<Object>}
   */
  async releaseLegalHold(transactionId, options = {}) {
    const { releasedBy = 'admin' } = options;
    const tx = await this.getTransactionById(transactionId);
    if (!tx) {
      throw new Error(`Transaction ${transactionId} not found`);
    }

    await this.db('transactions')
      .where('id', tx.id)
      .update({
        legal_hold: false,
        legal_hold_reason: null,
        legal_hold_placed_at: null,
        legal_hold_placed_by: null,
        updated_at: new Date(),
      });

    this.logger.info({ transactionId: tx.transaction_id, releasedBy }, 'Legal hold released on transaction');
    return this.getTransactionById(tx.id);
  }

  /**
   * Get transactions for a contract
   */
  async getContractTransactions(contractId, limit = 100, offset = 0) {
    return this.db('transactions')
      .where('contract_id', contractId)
      .where('status', 'completed')
      .orderBy('created_at', 'desc')
      .limit(limit)
      .offset(offset);
  }

  /**
   * Get paginated price points from completed purchases for a contract.
   */
  async getPriceHistory(contractId, { from, to, resolution, limit, offset }) {
    const createBaseQuery = () => {
      let query = this.db('transactions')
        .where('contract_id', contractId)
        .where('status', 'completed');
      if (from) query = query.where('created_at', '>=', from);
      if (to) query = query.where('created_at', '<=', to);
      return query;
    };

    if (resolution === 'raw') {
      const count = await createBaseQuery().count({ total: 'id' }).first();
      const rows = await createBaseQuery()
        .select('created_at as timestamp', 'price_per_share as price', 'total_amount as volume')
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .limit(limit)
        .offset(offset);

      return {
        total: Number(count?.total || 0),
        data: rows.map(row => ({
          timestamp: new Date(row.timestamp).toISOString(),
          price: Number(row.price),
          volume: Number(row.volume),
          transactions: 1,
        })),
      };
    }

    const bucket = resolution === 'hour' ? 'hour' : 'day';
    const isPostgres = ['pg', 'postgres', 'postgresql'].includes(this.db.client.config.client);
    const bucketExpression = isPostgres
      ? `date_trunc('${bucket}', created_at)`
      : bucket === 'hour'
        ? "strftime('%Y-%m-%dT%H:00:00Z', created_at)"
        : "strftime('%Y-%m-%dT00:00:00Z', created_at)";
    const bucketQuery = () => createBaseQuery()
      .select(this.db.raw(`${bucketExpression} as timestamp`))
      .avg({ price: 'price_per_share' })
      .sum({ volume: 'total_amount' })
      .count({ transactions: 'id' })
      .groupByRaw(bucketExpression);
    const total = await this.db
      .from(createBaseQuery().select(this.db.raw(`${bucketExpression} as timestamp`)).groupByRaw(bucketExpression).as('price_buckets'))
      .count({ total: '*' })
      .first();
    const rows = await bucketQuery()
      .orderBy('timestamp', 'asc')
      .limit(limit)
      .offset(offset);

    return {
      total: Number(total?.total || 0),
      data: rows.map(row => ({
        timestamp: new Date(row.timestamp).toISOString(),
        price: Number(row.price),
        volume: Number(row.volume),
        transactions: Number(row.transactions),
      })),
    };
  }

  /**
   * Get transactions for a buyer
   */
  async getBuyerTransactions(buyerAddress, limit = 100, offset = 0) {
    return this.db('transactions')
      .where('buyer_address', buyerAddress)
      .where('status', 'completed')
      .orderBy('created_at', 'desc')
      .limit(limit)
      .offset(offset);
  }

  /**
   * Get transaction count for a contract
   */
  async getContractTransactionCount(contractId) {
    const result = await this.db('transactions')
      .where('contract_id', contractId)
      .where('status', 'completed')
      .count('* as count')
      .first();
    return result?.count || 0;
  }

  /**
   * Get transaction volume for a contract (total USD value)
   */
  async getContractVolume(contractId) {
    const result = await this.db('transactions')
      .where('contract_id', contractId)
      .where('status', 'completed')
      .sum('total_amount as volume')
      .first();
    return result?.volume || '0';
  }

  /**
   * Get user activity
   */
  async getUserActivity(walletAddress) {
    return this.db('user_activity')
      .where('wallet_address', walletAddress)
      .first();
  }

  /**
   * Get top buyers by spending
   */
  async getTopBuyers(limit = 10) {
    return this.db('user_activity')
      .orderBy('total_spent', 'desc')
      .limit(limit);
  }

  /**
   * Get active users count (users with purchases in last N days)
   */
  async getActiveUsersCount(days = 7) {
    const result = await this.db('user_activity')
      .where('last_purchase_at', '>=', new Date(Date.now() - days * 24 * 60 * 60 * 1000))
      .count('* as count')
      .first();
    return result?.count || 0;
  }

  /**
   * Get all-time metrics
   */
  async getAllTimeMetrics() {
    const vaultMetrics = await this.getVaultAggregateMetrics();

    let totalTransactions = 0n;
    let totalVolume = 0n;
    let totalShares = 0n;
    let uniqueAssets = 0;

    for (const v of vaultMetrics) {
      totalTransactions += BigInt(v.total_tx_count || 0);
      totalVolume += this._toScaledInt(v.total_volume || 0);
      totalShares += this._toScaledInt(v.total_shares || 0);
      if (v.contract_id) uniqueAssets++;
    }

    const buyerResult = await this.db('transactions')
      .where('status', 'completed')
      .countDistinct('buyer_address as count')
      .first();
    const uniqueBuyers = Number(buyerResult?.count || 0);

    return {
      totalTransactions: Number(totalTransactions),
      totalVolume: this._fromScaledInt(totalVolume),
      totalShares: this._fromScaledInt(totalShares),
      uniqueBuyers,
      uniqueAssets,
      averageTransactionSize: totalTransactions > 0n
        ? this._fromScaledInt((totalVolume * 100000000n) / totalTransactions, 8)
        : '0',
    };
  }

  /**
   * Get highly optimized aggregate metrics for all fractional vaults using raw SQL CTEs
   */
  async getVaultAggregateMetrics() {
    const isPg = this.db.client.config.client === 'pg';
    let rawQuery;

    if (isPg) {
      rawQuery = `
        WITH live_data AS (
          SELECT 
            contract_id,
            COUNT(id) as live_tx_count,
            SUM(total_amount) as live_volume,
            SUM(shares_purchased) as live_shares,
            COUNT(DISTINCT buyer_address) as live_unique_buyers,
            MAX(price_per_share) as latest_price
          FROM transactions
          WHERE created_at >= NOW() - INTERVAL '24 hours'
            AND status = 'completed'
          GROUP BY contract_id
        )
        SELECT 
          COALESCE(l.contract_id, h.contract_id) as contract_id,
          COALESCE(l.live_tx_count, 0) + COALESCE(h.historical_tx_count, 0) as total_tx_count,
          COALESCE(l.live_volume, 0) + COALESCE(h.historical_volume, 0) as total_volume,
          COALESCE(l.live_shares, 0) + COALESCE(h.historical_shares, 0) as total_shares,
          COALESCE(l.live_unique_buyers, 0) + COALESCE(h.historical_unique_buyers, 0) as approximate_unique_buyers,
          l.latest_price
        FROM live_data l
        FULL OUTER JOIN mv_historical_vault_metrics h ON l.contract_id = h.contract_id
      `;
    } else {
      // SQLite fallback (no FULL OUTER JOIN, using LEFT JOIN and UNION)
      rawQuery = `
        WITH live_data AS (
          SELECT 
            contract_id,
            COUNT(id) as live_tx_count,
            SUM(total_amount) as live_volume,
            SUM(shares_purchased) as live_shares,
            COUNT(DISTINCT buyer_address) as live_unique_buyers,
            MAX(price_per_share) as latest_price
          FROM transactions
          WHERE created_at >= datetime('now', '-1 day')
            AND status = 'completed'
          GROUP BY contract_id
        )
        SELECT 
          COALESCE(l.contract_id, h.contract_id) as contract_id,
          COALESCE(l.live_tx_count, 0) + COALESCE(h.historical_tx_count, 0) as total_tx_count,
          COALESCE(l.live_volume, 0) + COALESCE(h.historical_volume, 0) as total_volume,
          COALESCE(l.live_shares, 0) + COALESCE(h.historical_shares, 0) as total_shares,
          COALESCE(l.live_unique_buyers, 0) + COALESCE(h.historical_unique_buyers, 0) as approximate_unique_buyers,
          l.latest_price
        FROM live_data l
        LEFT JOIN mv_historical_vault_metrics h ON l.contract_id = h.contract_id
        UNION
        SELECT 
          COALESCE(l.contract_id, h.contract_id) as contract_id,
          COALESCE(l.live_tx_count, 0) + COALESCE(h.historical_tx_count, 0) as total_tx_count,
          COALESCE(l.live_volume, 0) + COALESCE(h.historical_volume, 0) as total_volume,
          COALESCE(l.live_shares, 0) + COALESCE(h.historical_shares, 0) as total_shares,
          COALESCE(l.live_unique_buyers, 0) + COALESCE(h.historical_unique_buyers, 0) as approximate_unique_buyers,
          l.latest_price
        FROM mv_historical_vault_metrics h
        LEFT JOIN live_data l ON l.contract_id = h.contract_id
      `;
    }

    const result = await this.db.raw(rawQuery);
    return result.rows || result;
  }


  _toScaledInt(value) {
    return toScaledInt(value);
  }

  _fromScaledInt(value, scale = 8) {
    return fromScaledInt(value, scale);
  }

  /**
   * Get metrics for a date range
   */
  async getMetricsForDateRange(fromDate, toDate) {
    const transactions = await this.db('transactions')
      .select('total_amount', 'buyer_address', 'contract_id')
      .where('status', 'completed')
      .where('created_at', '>=', fromDate)
      .where('created_at', '<=', toDate);

    const totalVolumeScaled = transactions.reduce((sum, t) => sum + this._toScaledInt(t.total_amount), 0n);
    const totalTransactions = transactions.length;
    const uniqueBuyers = new Set(transactions.map(t => t.buyer_address)).size;
    const uniqueAssets = new Set(transactions.map(t => t.contract_id)).size;
    const averageScaled = totalTransactions > 0
      ? (totalVolumeScaled * 100000000n) / BigInt(totalTransactions)
      : 0n;

    return {
      period: `${fromDate.toISOString().split('T')[0]} to ${toDate.toISOString().split('T')[0]}`,
      totalVolume: this._fromScaledInt(totalVolumeScaled),
      totalTransactions,
      uniqueBuyers,
      uniqueAssets,
      averageTransactionSize: this._fromScaledInt(averageScaled, 8),
    };
  }

  /**
   * Compute daily analytics for a specific date
   */
  async computeDailyAnalytics(date) {
    const startOfDay = new Date(date);
    startOfDay.setHours(0, 0, 0, 0);

    const endOfDay = new Date(date);
    endOfDay.setHours(23, 59, 59, 999);

    const transactions = await this.db('transactions')
      .select('contract_id', 'buyer_address', 'total_amount')
      .where('status', 'completed')
      .where('created_at', '>=', startOfDay)
      .where('created_at', '<=', endOfDay);

    const transactionsCount = transactions.length;
    const totalVolumeScaled = transactions.reduce((sum, t) => sum + this._toScaledInt(t.total_amount), 0n);
    const uniqueBuyers = new Set(transactions.map(t => t.buyer_address)).size;
    const uniqueAssets = new Set(transactions.map(t => t.contract_id)).size;
    const averageScaled = transactionsCount > 0
      ? (totalVolumeScaled * 100000000n) / BigInt(transactionsCount)
      : 0n;
    const totalVolume = this._fromScaledInt(totalVolumeScaled);
    const averageTransactionSize = this._fromScaledInt(averageScaled, 8);

    const metadata = {
      topAssets: this._getTopAssetsForDay(transactions, 5),
      assetTypeBreakdown: this._getAssetTypeBreakdown(transactions),
    };

    const dateStr = date.toISOString().split('T')[0];
    const existing = await this.db('daily_analytics')
      .where('date', dateStr)
      .first();

    if (existing) {
      return this.db('daily_analytics')
        .where('date', dateStr)
        .update({
          transactions_count: transactionsCount,
          total_volume: totalVolume,
          unique_buyers: uniqueBuyers,
          unique_assets_traded: uniqueAssets,
          average_transaction_size: averageTransactionSize,
          metadata,
          updated_at: new Date(),
        })
        .returning('*');
    } else {
      return this.db('daily_analytics').insert({
        date: dateStr,
        transactions_count: transactionsCount,
        total_volume: totalVolume,
        unique_buyers: uniqueBuyers,
        unique_assets_traded: uniqueAssets,
        average_transaction_size: averageTransactionSize,
        metadata,
        created_at: new Date(),
        updated_at: new Date(),
      }).returning('*');
    }
  }

  /**
   * Get daily analytics for a date range
   */
  async getDailyAnalyticsForRange(fromDate, toDate) {
    const dateStr = d => d.toISOString().split('T')[0];
    return this.db('daily_analytics')
      .where('date', '>=', dateStr(fromDate))
      .where('date', '<=', dateStr(toDate))
      .orderBy('date', 'desc');
  }

  /**
   * Helper: Extract top assets from transactions for a day
   */
  _getTopAssetsForDay(transactions, limit = 5) {
    const assets = {};
    for (const tx of transactions) {
      if (!assets[tx.contract_id]) {
        assets[tx.contract_id] = { volume: 0n, count: 0 };
      }
      assets[tx.contract_id].volume += this._toScaledInt(tx.total_amount);
      assets[tx.contract_id].count += 1;
    }

    return Object.entries(assets)
      .map(([contractId, data]) => ({
        contractId,
        volume: this._fromScaledInt(data.volume),
        count: data.count,
      }))
      .sort((a, b) => {
        const av = this._toScaledInt(a.volume);
        const bv = this._toScaledInt(b.volume);
        if (av === bv) return 0;
        return av > bv ? -1 : 1;
      })
      .slice(0, limit);
  }

  /**
   * Helper: Get asset type breakdown (stub — would need asset metadata lookup)
   */
  _getAssetTypeBreakdown(transactions) {
    // This would require joining with assets table in real scenario
    return {};
  }
}

/**
 * Factory function to create TransactionService
 */
export function createTransactionService(db, logger) {
  return new TransactionService(db, logger);
}
