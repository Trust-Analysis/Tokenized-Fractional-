// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

/**
 * src/routes/purchases.js — Purchase event recording endpoints
 *
 * The frontend calls these endpoints after a blockchain transaction
 * completes to log the purchase event for analytics.
 *
 * Endpoints:
 * - POST /purchases — Record a purchase event
 * - GET /purchases/:transactionId — Get purchase details
 * - GET /purchases/contract/:contractId — Get purchases for an asset
 */

import { Router } from 'express';
import { invalidatePriceHistoryCache } from '../../services/priceHistoryCache.js';
import { onBackgroundError } from '../utils/backgroundTask.js';

/**
 * Factory function to create purchase routes
 * @param {TransactionService} transactionService
 * @param {Object} logger
 * @returns {Router}
 */
const MAX_PURCHASE_PAGE_SIZE = 100;
const DEFAULT_PURCHASE_PAGE_SIZE = 20;

export function normalizePurchasePagination(query = {}) {
  const rawLimit = Number.parseInt(query.limit ?? DEFAULT_PURCHASE_PAGE_SIZE, 10);
  const rawOffset = Number.parseInt(query.offset ?? 0, 10);
  const limit = Number.isFinite(rawLimit)
    ? Math.min(Math.max(rawLimit, 1), MAX_PURCHASE_PAGE_SIZE)
    : DEFAULT_PURCHASE_PAGE_SIZE;
  const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? rawOffset : 0;
  return { limit, offset };
}

export function buildPurchaseAggregates(transactions = []) {
  let totalShares = 0;
  let totalVolume = 0;
  for (const tx of transactions) {
    totalShares += Number.parseFloat(tx.shares_purchased ?? tx.sharesPurchased ?? 0) || 0;
    totalVolume += Number.parseFloat(tx.total_amount ?? tx.totalAmount ?? 0) || 0;
  }
  return {
    totalPurchases: transactions.length,
    totalShares,
    totalVolume,
  };
}

function createListingRateLimiter({ windowMs = 60_000, max = 60 } = {}) {
  const hits = new Map();
  return (req, res, next) => {
    const key = req.ip || req.headers["x-forwarded-for"] || "unknown";
    const now = Date.now();
    const entry = hits.get(key);
    if (!entry || now - entry.windowStart >= windowMs) {
      hits.set(key, { windowStart: now, count: 1 });
      return next();
    }
    entry.count += 1;
    if (entry.count > max) {
      return res.status(429).json({ error: "Too many purchase requests", code: "RATE_LIMITED" });
    }
    return next();
  };
}

function getAuthenticatedCaller(req) {
  const role = String(req.user?.role ?? req.auth?.role ?? "").toLowerCase();
  const isAdmin = Boolean(req.apiKey || req.adminVerified || role === "admin" || role === "operator");
  const tokenAddress = String(
    req.user?.walletAddress ?? req.user?.wallet_address ?? req.auth?.walletAddress ?? ""
  ).trim();
  const challengeAddress = String(req.headers["x-buyer-address"] ?? "").trim();
  const challengeSig = String(req.headers["x-buyer-signature"] ?? "").trim();
  const verifiedAddress = req.verifiedBuyerAddress || (challengeAddress && challengeSig ? challengeAddress : tokenAddress);
  return {
    isAdmin,
    address: verifiedAddress ? verifiedAddress.toLowerCase() : "",
    hasAuth: Boolean(isAdmin || tokenAddress || (challengeAddress && challengeSig) || req.headers.authorization || req.headers["x-api-key"]),
  };
}

export function createPurchaseRoutes(transactionService, logger, adminAuth = null) {
  const router = Router();
  const readLimiter = createListingRateLimiter({ windowMs: 60_000, max: 60 });

  const requireAdmin = (req, res, next) => {
    if (adminAuth) {
      return adminAuth(req, res, next);
    }
    const apiKey = req.headers['x-api-key'];
    if (apiKey || req.user?.role === 'admin') {
      return next();
    }
    return res.status(401).json({ error: 'Unauthorized: Admin authentication required', code: 'UNAUTHORIZED' });
  };

  /**
   * POST /purchases/:transactionId/legal-hold
   * Issue #912: Admin-only endpoint to place a legal hold on a transaction
   */
  router.post('/:transactionId/legal-hold', requireAdmin, async (req, res) => {
    try {
      const { transactionId } = req.params;
      const { reason } = req.body || {};
      const placedBy = req.apiKey?.id || req.user?.id || 'admin';

      const updated = await transactionService.placeLegalHold(transactionId, { reason, placedBy });
      res.json({
        success: true,
        message: 'Legal hold placed successfully',
        transaction: updated,
      });
    } catch (error) {
      if (error.message.includes('not found')) {
        return res.status(404).json({ error: error.message, code: 'NOT_FOUND' });
      }
      res.status(500).json({ error: error.message });
    }
  });

  /**
   * DELETE /purchases/:transactionId/legal-hold
   * Issue #912: Admin-only endpoint to release a legal hold on a transaction
   */
  router.delete('/:transactionId/legal-hold', requireAdmin, async (req, res) => {
    try {
      const { transactionId } = req.params;
      const releasedBy = req.apiKey?.id || req.user?.id || 'admin';

      const updated = await transactionService.releaseLegalHold(transactionId, { releasedBy });
      res.json({
        success: true,
        message: 'Legal hold released successfully',
        transaction: updated,
      });
    } catch (error) {
      if (error.message.includes('not found')) {
        return res.status(404).json({ error: error.message, code: 'NOT_FOUND' });
      }
      res.status(500).json({ error: error.message });
    }
  });

  /**
   * GET /purchases/:transactionId/legal-hold
   * Issue #912: Check legal hold status on a transaction
   */
  router.get('/:transactionId/legal-hold', requireAdmin, async (req, res) => {
    try {
      const { transactionId } = req.params;
      const tx = await transactionService.getTransactionById(transactionId);
      if (!tx) {
        return res.status(404).json({ error: `Transaction ${transactionId} not found`, code: 'NOT_FOUND' });
      }
      res.json({
        transactionId: tx.transaction_id,
        legalHold: Boolean(tx.legal_hold),
        reason: tx.legal_hold_reason || null,
        placedAt: tx.legal_hold_placed_at || null,
        placedBy: tx.legal_hold_placed_by || null,
      });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  /**
   * POST /purchases
   * Record a purchase/share buy event from the blockchain
   *
   * Body:
   * {
   *   contractId: string,
   *   buyerAddress: string,
   *   sharesPurchased: number,
   *   pricePerShare: number,
   *   totalAmount: number,
   *   paymentToken: string,
   *   blockchainHash?: string (optional Soroban tx hash)
   * }
   */
  router.post('/', async (req, res) => {
    try {
      const {
        contractId,
        buyerAddress,
        sharesPurchased,
        pricePerShare,
        totalAmount,
        paymentToken,
        blockchainHash,
      } = req.body;

      // Validate required fields
      const required = ['contractId', 'buyerAddress', 'sharesPurchased', 'pricePerShare', 'totalAmount', 'paymentToken'];
      const missing = required.filter(field => !req.body[field]);
      if (missing.length > 0) {
        logger.warn({ missing, requestId: req.requestId }, 'Missing required fields');
        return res.status(400).json({
          error: 'Missing required fields',
          missingFields: missing,
        });
      }

      // Validate data types
      if (typeof contractId !== 'string' || !contractId.startsWith('C')) {
        return res.status(400).json({ error: 'Invalid contractId' });
      }

      if (typeof buyerAddress !== 'string' || buyerAddress.length < 10) {
        return res.status(400).json({ error: 'Invalid buyerAddress' });
      }

      let normalizedShares;
      let normalizedPrice;
      let normalizedTotal;
      try {
        normalizedShares = normalizeDecimalString(sharesPurchased);
        normalizedPrice = normalizeDecimalString(pricePerShare);
        normalizedTotal = normalizeDecimalString(totalAmount);
      } catch (error) {
        return res.status(400).json({ error: error.message });
      }
      if (Number(normalizedShares) <= 0) {
        return res.status(400).json({ error: 'sharesPurchased must be a positive number' });
      }

      if (Number(normalizedPrice) <= 0) {
        return res.status(400).json({ error: 'pricePerShare must be a positive number' });
      }

      if (Number(normalizedTotal) <= 0) {
        return res.status(400).json({ error: 'totalAmount must be a positive number' });
      }

      // Record the purchase
      const transaction = await transactionService.recordPurchase({
        contractId,
        buyerAddress,
        sharesPurchased: normalizedShares,
        pricePerShare: normalizedPrice,
        totalAmount: normalizedTotal,
        paymentToken,
        blockchainHash: blockchainHash || null,
        metadata: {
          recordedAt: new Date().toISOString(),
          userAgent: req.headers['user-agent'],
        },
      });

      logger.info({
        transactionId: transaction.transaction_id,
        contractId,
        buyerAddress: buyerAddress.slice(0, 10) + '...',
        sharesPurchased,
        totalAmount,
        requestId: req.requestId,
      }, 'Purchase recorded');

      // Invalidate cached price history so the next query reflects the new trade
      // A stale price-history cache self-heals on TTL expiry, so this must not
      // fail the purchase, but a failure is logged and counted.
      invalidatePriceHistoryCache(contractId).catch(onBackgroundError('priceHistory.invalidate', {
        log: req.log ?? logger,
        context: { contractId, requestId: req.requestId },
      }));

      res.status(201).json({
        data: {
          transactionId: transaction.transaction_id,
          contractId: transaction.contract_id,
          status: transaction.status,
          createdAt: transaction.created_at,
        },
        message: 'Purchase recorded successfully',
      });
    } catch (error) {
      logger.error({ error: error.message, requestId: req.requestId }, 'Failed to record purchase');
      res.status(500).json({
        error: 'Failed to record purchase',
        message: error.message,
      });
    }
  });

  /**
   * GET /purchases/:transactionId
   * Get purchase details
   */
  router.get('/:transactionId', readLimiter, async (req, res) => {
    try {
      const { transactionId } = req.params;
      const caller = getAuthenticatedCaller(req);
      if (!caller.hasAuth) {
        return res.status(401).json({ error: 'Authentication required', code: 'UNAUTHORIZED' });
      }

      const transaction = await transactionService.getTransaction(transactionId);
      if (!transaction) {
        logger.warn({ transactionId, requestId: req.requestId }, 'Transaction not found');
        return res.status(404).json({ error: 'Transaction not found' });
      }

      const buyer = String(transaction.buyer_address ?? "").toLowerCase();
      if (!caller.isAdmin && (!caller.address || caller.address !== buyer)) {
        return res.status(403).json({ error: 'Forbidden', code: 'FORBIDDEN' });
      }

      const result = {
        transactionId: transaction.transaction_id,
        contractId: transaction.contract_id,
        buyerAddress: transaction.buyer_address,
        sharesPurchased: formatDecimalString(transaction.shares_purchased),
        pricePerShare: formatDecimalString(transaction.price_per_share),
        totalAmount: formatDecimalString(transaction.total_amount),
        totalAmountFormatted: `$${formatDecimalString(transaction.total_amount)}`,
        paymentToken: transaction.payment_token,
        status: transaction.status,
        blockchainHash: transaction.blockchain_hash,
        createdAt: transaction.created_at,
        metadata: transaction.metadata || {},
      };

      logger.info({ transactionId, requestId: req.requestId }, 'Transaction details retrieved');
      res.json({ data: result });
    } catch (error) {
      logger.error({ error: error.message, requestId: req.requestId }, 'Failed to get transaction');
      res.status(500).json({
        error: 'Failed to retrieve transaction',
        message: error.message,
      });
    }
  });

  router.get('/contract/:contractId', readLimiter, async (req, res) => {
    try {
      const { contractId } = req.params;
      const { limit, offset } = normalizePurchasePagination(req.query);
      const caller = getAuthenticatedCaller(req);

      const transactions = await transactionService.getContractTransactions(
        contractId,
        limit,
        offset,
      );
      const list = Array.isArray(transactions) ? transactions : [];
      const aggregates = buildPurchaseAggregates(list);

      if (!caller.isAdmin && !caller.address) {
        return res.json({
          contractId,
          aggregates,
          pagination: { limit, offset, count: 0 },
        });
      }

      const visible = caller.isAdmin
        ? list
        : list.filter((tx) => String(tx.buyer_address ?? "").toLowerCase() === caller.address);

      const result = visible.map((tx) => ({
        transactionId: tx.transaction_id,
        buyerAddress: tx.buyer_address,
        sharesPurchased: formatDecimalString(tx.shares_purchased),
        pricePerShare: formatDecimalString(tx.price_per_share),
        totalAmount: formatDecimalString(tx.total_amount),
        totalAmountFormatted: `$${formatDecimalString(tx.total_amount)}`,
        createdAt: tx.created_at,
      }));

      logger.info({ contractId, count: result.length, requestId: req.requestId }, 'Contract purchases retrieved');
      res.json({
        data: result,
        aggregates,
        pagination: { limit, offset, count: result.length },
      });
    } catch (error) {
      logger.error({ error: error.message, requestId: req.requestId }, 'Failed to get contract purchases');
      res.status(500).json({
        error: 'Failed to retrieve contract purchases',
        message: error.message,
      });
    }
  });
  return router;
}
