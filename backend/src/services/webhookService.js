// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

import {
  createHmac,
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'crypto';
import { parseWebhookUrl, postWebhook } from '../utils/safeWebhookRequest.js';

const SIGNATURE_PREFIX = 'sha256=';
const DEFAULT_BACKOFF_SCHEDULE_MS = [60_000, 300_000, 1_800_000]; // 1m, 5m, 30m
const MAX_BACKOFF_MS = 1_800_000; // 30m cap
const HKDF_INFO = Buffer.from('rwa-webhook-payload-encryption-v1', 'utf8');
const MIN_SECRET_BYTES = 32;

function getHeader(headers, name) {
  if (!headers) return undefined;
  if (typeof headers.get === 'function') {
    return headers.get(name) ?? headers.get(name.toLowerCase()) ?? undefined;
  }
  const target = name.toLowerCase();
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === target);
  return entry ? entry[1] : undefined;
}

function parseRetryAfterMs(headerValue, nowMs = Date.now()) {
  if (headerValue === undefined || headerValue === null) return null;
  const raw = Array.isArray(headerValue) ? headerValue[0] : String(headerValue);
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (/^\d+$/.test(trimmed)) {
    return Math.max(0, Number(trimmed) * 1000);
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isNaN(parsedDate)) return null;
  return Math.max(0, parsedDate - nowMs);
}

function isRetryableStatus(status) {
  if (!Number.isInteger(status) || status < 100) return false;
  if (status >= 200 && status < 400) return false;
  if (status >= 400 && status < 500) {
    return status === 408 || status === 429;
  }
  return status >= 500;
}

function validateWebhookSecret(secret) {
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new Error('Webhook secret must be a non-empty string');
  }
  if (/^[0-9a-f]+$/i.test(secret)) {
    if (secret.length < MIN_SECRET_BYTES * 2) {
      throw new Error('Hex webhook secret must be at least 64 characters (32 bytes)');
    }
    return;
  }
  if (Buffer.byteLength(secret, 'utf8') < MIN_SECRET_BYTES) {
    throw new Error('Webhook secret must be at least 32 bytes');
  }
}

function deriveEncryptionKey(secret, salt) {
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new Error('Encryption secret must be a non-empty string');
  }
  if (typeof salt !== 'string' || salt.length === 0) {
    throw new Error('Encryption salt must be a non-empty string');
  }
  return Buffer.from(
    hkdfSync('sha256', Buffer.from(secret, 'utf8'), Buffer.from(salt, 'utf8'), HKDF_INFO, 32),
  );
}

export const WEBHOOK_EVENTS = {
  ASSET_CREATED: 'asset.created',
  ASSET_UPDATED: 'asset.updated',
  ASSET_DELETED: 'asset.deleted',
  ASSET_APPROVED: 'asset.approved',
  TRANSACTION_CREATED: 'transaction.created',
  TRANSACTION_COMPLETED: 'transaction.completed',
  TRANSACTION_FAILED: 'transaction.failed',
  USER_ACTION: 'user.action',
  CUSTOM_EVENT: 'custom.event',
};

class WebhookService {
  constructor(logger = console, requestWebhook = postWebhook, options = {}) {
    this.logger = logger;
    this.requestWebhook = requestWebhook;
    this.webhooks = new Map(); // id -> webhook config
    this.deliveries = new Map(); // deliveryId -> delivery log
    this.maxRetries = options.maxRetries ?? 5;
    this.maxDeliveryLogs = Number(process.env.WEBHOOK_MAX_DELIVERY_LOGS || 500);
    this.secretEncryptionKey = process.env.WEBHOOK_SECRET_ENCRYPTION_KEY || '';
    this.backoffScheduleMs = options.backoffScheduleMs || DEFAULT_BACKOFF_SCHEDULE_MS;
    this.maxBackoffMs = options.maxBackoffMs ?? MAX_BACKOFF_MS;
    this.random = options.random || Math.random;
    this.sleep = options.sleep || ((ms) => new Promise((res) => setTimeout(res, ms)));
  }

  /**
   * Register a new webhook endpoint.
   */
  registerWebhook({ url, secret, eventTypes = [], ipWhitelist = [], description = '', encrypted = false }) {
    parseWebhookUrl(url);

    if (secret !== undefined && secret !== null) {
      validateWebhookSecret(secret);
    }

    const id = randomUUID();
    const webhookSecret = secret ?? randomBytes(32).toString('hex');
    const salt = randomBytes(16).toString('hex');
    const webhook = {
      id,
      url,
      secret: webhookSecret,
      salt,
      eventTypes: Array.isArray(eventTypes) ? eventTypes : [],
      ipWhitelist: Array.isArray(ipWhitelist) ? ipWhitelist : [],
      description,
      encrypted: Boolean(encrypted),
      active: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    this.webhooks.set(id, webhook);
    this.logger.info({ webhookId: id, url }, 'Webhook registered successfully');
    return webhook;
  }

  getWebhook(id) {
    return this.webhooks.get(id) || null;
  }

  /**
   * Return a webhook safe for API responses: never expose the secret,
   * only the last four characters as a fingerprint.
   */
  toPublicWebhook(webhook) {
    if (!webhook) return null;
    const { secret, ...rest } = webhook;
    return {
      ...rest,
      secretLast4: secret ? secret.slice(-4) : null,
    };
  }

  listWebhooks() {
    return Array.from(this.webhooks.values()).map(webhook => this.toPublicWebhook(webhook));
  }

  /**
   * Rotate a webhook's secret and return the new secret once.
   */
  rotateSecret(id) {
    const webhook = this.getWebhook(id);
    if (!webhook) {
      throw new Error('Webhook not found');
    }

    const newSecret = randomBytes(32).toString('hex');
    const newSalt = randomBytes(16).toString('hex');
    const updated = {
      ...webhook,
      secret: newSecret,
      salt: newSalt,
      updatedAt: new Date().toISOString(),
    };

    this.webhooks.set(id, updated);
    return {
      ...this.toPublicWebhook(updated),
      secret: newSecret,
    };
  }

  updateWebhook(id, updates = {}) {
    const webhook = this.getWebhook(id);
    if (!webhook) {
      throw new Error('Webhook not found');
    }

    const nextUpdates = { ...updates };
    if (Object.prototype.hasOwnProperty.call(updates, 'secret') && updates.secret !== undefined) {
      validateWebhookSecret(updates.secret);
      nextUpdates.salt = updates.salt || randomBytes(16).toString('hex');
    }

    const updated = {
      ...webhook,
      ...nextUpdates,
      updatedAt: new Date().toISOString(),
    };

    this.webhooks.set(id, updated);
    return updated;
  }

  deleteWebhook(id) {
    if (!this.webhooks.has(id)) {
      throw new Error('Webhook not found');
    }
    this.webhooks.delete(id);
    return true;
  }

  /**
   * Generate HMAC SHA256 signature for payload validation.
   */
  generateSignature(payloadString, secret) {
    return createHmac('sha256', secret).update(payloadString).digest('hex');
  }

  /**
   * Verify payload signature using constant-time comparison.
   */
  verifySignature(payloadString, signature, secret) {
    if (typeof signature !== 'string' || !signature.startsWith(SIGNATURE_PREFIX)) {
      return false;
    }

    const hexSignature = signature.slice(SIGNATURE_PREFIX.length);
    if (
      hexSignature.length === 0 ||
      hexSignature.length % 2 !== 0 ||
      !/^[0-9a-f]+$/i.test(hexSignature)
    ) {
      return false;
    }

    const providedBuffer = Buffer.from(hexSignature, 'hex');
    const expectedHex = this.generateSignature(payloadString, secret);
    const expectedBuffer = Buffer.from(expectedHex, 'hex');

    if (providedBuffer.length !== expectedBuffer.length) {
      return false;
    }

    return timingSafeEqual(providedBuffer, expectedBuffer);
  }

  /**
   * Encrypt payload using AES-256-GCM with an HKDF-derived key and salt.
   */
  encryptPayload(payloadObj, secret, salt = randomBytes(16).toString('hex')) {
    const key = deriveEncryptionKey(secret, salt);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);

    let encrypted = cipher.update(JSON.stringify(payloadObj), 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const authTag = cipher.getAuthTag().toString('hex');

    return {
      iv: iv.toString('hex'),
      authTag,
      salt,
      data: encrypted,
    };
  }

  /**
   * Decrypt AES-256-GCM encrypted payload with an HKDF-derived key and salt.
   */
  decryptPayload(encryptedObj, secret, saltOverride = null) {
    const salt = saltOverride || encryptedObj?.salt;
    const key = deriveEncryptionKey(secret, salt);
    const iv = Buffer.from(encryptedObj.iv, 'hex');
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(Buffer.from(encryptedObj.authTag, 'hex'));

    let decrypted = decipher.update(encryptedObj.data, 'hex', 'utf8');
    decrypted += decipher.final('utf8');
    return JSON.parse(decrypted);
  }

  /**
   * Dispatch an event to all subscribed webhooks.
   */
  async dispatchEvent(eventType, eventData) {
    const matchingWebhooks = Array.from(this.webhooks.values()).filter(
      w => w.active && (w.eventTypes.includes('*') || w.eventTypes.includes(eventType))
    );

    const eventId = randomUUID();
    const timestamp = new Date().toISOString();
    const deliveryPromises = matchingWebhooks.map(webhook =>
      this.deliverWebhook(webhook, eventType, eventData, 1, eventId, timestamp)
    );

    return Promise.all(deliveryPromises);
  }

  /**
   * Execute webhook delivery with retry logic and backoff.
   * eventId and timestamp stay constant for every attempt of the same event;
   * only attempt changes, allowing receivers to deduplicate safely.
   */
  async deliverWebhook(
    webhook,
    eventType,
    eventData,
    attempt = 1,
    eventId = randomUUID(),
    timestamp = new Date().toISOString(),
  ) {
    const deliveryId = eventId;
    const logId = `${eventId}:${attempt}`;

    let payload = {
      id: eventId,
      event_id: eventId,
      attempt,
      event: eventType,
      timestamp,
      data: eventData,
    };

    let bodyString = JSON.stringify(payload);
    let isEncrypted = false;

    if (webhook.encrypted) {
      payload = this.encryptPayload(payload, webhook.secret, webhook.salt);
      bodyString = JSON.stringify(payload);
      isEncrypted = true;
    }

    const signature = this.generateSignature(bodyString, webhook.secret);

    const deliveryLog = {
      id: logId,
      deliveryId,
      eventId,
      webhookId: webhook.id,
      url: webhook.url,
      eventType,
      attempt,
      status: 'pending',
      statusCode: null,
      responseBody: null,
      error: null,
      isEncrypted,
      signature,
      durationMs: 0,
      timestamp,
    };

    const startTime = Date.now();

    try {
      // Execute fetch with custom headers
      const headers = {
        'Content-Type': 'application/json',
        'X-Webhook-Signature': `sha256=${signature}`,
        'X-Webhook-Event': eventType,
        'X-Webhook-Delivery': deliveryId,
        'X-Webhook-Event-ID': eventId,
        'X-Webhook-Attempt': String(attempt),
        'X-Webhook-Encrypted': isEncrypted ? 'true' : 'false',
        'User-Agent': 'RWA-Platform-Webhook/1.0',
      };

      const response = await this.requestWebhook(webhook.url, {
        headers,
        body: bodyString,
        redirect: 'manual',
      });

      deliveryLog.durationMs = Date.now() - startTime;
      deliveryLog.statusCode = response.status;

      let text = '';
      try {
        text = await response.text();
      } catch {
        text = '';
      }
      deliveryLog.responseBody = text.slice(0, 1000);

      if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
        const redirectError = new Error(
          `Webhook redirect responses are not allowed (HTTP ${response.status})`,
        );
        redirectError.status = response.status;
        redirectError.retryable = false;
        throw redirectError;
      }

      if (response.ok) {
        deliveryLog.status = 'success';
        this.deliveries.set(deliveryId, deliveryLog);
        this.enforceDeliveryRetention();
        this.logger.info(
          { webhookId: webhook.id, deliveryId, attempt },
          'Webhook delivery succeeded',
        );
        return deliveryLog;
      }

      const httpError = new Error(`HTTP status ${response.status}`);
      httpError.status = response.status;
      httpError.retryable = isRetryableStatus(response.status);
      httpError.retryAfter = getHeader(response.headers, 'retry-after');
      throw httpError;
    } catch (err) {
      deliveryLog.durationMs = Date.now() - startTime;
      if (deliveryLog.statusCode === null && Number.isInteger(err.status)) {
        deliveryLog.statusCode = err.status;
      }
      deliveryLog.status = 'failed';
      deliveryLog.error = err.message;
      this.deliveries.set(logId, deliveryLog);
      this.enforceDeliveryRetention();

      this.logger.warn(
        { webhookId: webhook.id, deliveryId, attempt, error: err.message },
        'Webhook delivery attempt failed',
      );

      const shouldRetry = err.retryable !== undefined ? err.retryable : true;
      // Retry with capped exponential backoff + jitter when retryable and attempt < maxRetries
      if (shouldRetry && attempt < this.maxRetries) {
        const delayMs = this.computeRetryDelay(attempt, err.retryAfter);
        await this.sleep(delayMs);
        return this.deliverWebhook(webhook, eventType, eventData, attempt + 1);
      }

      return deliveryLog;
    }
  }

  enforceDeliveryRetention() {
    const excess = this.deliveries.size - this.maxDeliveryLogs;
    if (excess <= 0) return;

    const oldestFirst = Array.from(this.deliveries.entries())
      .sort((a, b) => new Date(a[1].timestamp) - new Date(b[1].timestamp));
    for (const [id] of oldestFirst.slice(0, excess)) {
      this.deliveries.delete(id);
    }
  }

  /**
   * Compute retry delay in ms, honoring Retry-After if supplied, otherwise using
   * the capped backoff schedule with equal jitter.
   */
  computeRetryDelay(attempt, retryAfterHeader = null) {
    const retryAfterMs = parseRetryAfterMs(retryAfterHeader);
    if (retryAfterMs !== null) {
      return Math.min(retryAfterMs, this.maxBackoffMs);
    }

    const index = Math.min(Math.max(attempt - 1, 0), this.backoffScheduleMs.length - 1);
    const baseDelayMs = Math.min(this.backoffScheduleMs[index], this.maxBackoffMs);
    const half = baseDelayMs / 2;
    return Math.round(half + this.random() * half);
  }

  /**
   * Prune oldest delivery records when the store exceeds maxDeliveryLogs.
   */
  enforceDeliveryRetention() {
    while (this.deliveries.size > this.maxDeliveryLogs) {
      const oldestKey = this.deliveries.keys().next().value;
      if (oldestKey === undefined) break;
      this.deliveries.delete(oldestKey);
    }
  }

  /**
   * Replay a previous delivery.
   */
  async replayDelivery(deliveryId) {
    const existing = this.deliveries.get(deliveryId);
    if (!existing) {
      throw new Error('Delivery record not found');
    }

    const webhook = this.getWebhook(existing.webhookId);
    if (!webhook) {
      throw new Error('Webhook configuration no longer exists');
    }

    return this.deliverWebhook(
      webhook,
      existing.eventType,
      { replayedFrom: deliveryId },
      existing.attempt + 1,
      existing.eventId,
      existing.timestamp,
    );
  }

  /**
   * Send a test webhook payload.
   */
  async sendTestWebhook(webhookId) {
    const webhook = this.getWebhook(webhookId);
    if (!webhook) {
      throw new Error('Webhook not found');
    }

    const testData = {
      message: 'This is a test notification from RWA Marketplace Webhook System',
      test: true,
      timestamp: new Date().toISOString(),
    };

    return this.deliverWebhook(webhook, WEBHOOK_EVENTS.CUSTOM_EVENT, testData, 1);
  }

  /**
   * Get delivery records for a webhook.
   */
  getDeliveries(webhookId) {
    return Array.from(this.deliveries.values())
      .filter(d => d.webhookId === webhookId)
      .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
  }

  /**
   * Get overall webhook performance analytics.
   */
  getAnalytics() {
    const allDeliveries = Array.from(this.deliveries.values());
    const totalDeliveries = allDeliveries.length;
    const successful = allDeliveries.filter(d => d.status === 'success').length;
    const failed = allDeliveries.filter(d => d.status === 'failed').length;

    const avgLatency = totalDeliveries > 0
      ? Math.round(allDeliveries.reduce((acc, d) => acc + (d.durationMs || 0), 0) / totalDeliveries)
      : 0;

    const eventsBreakdown = {};
    allDeliveries.forEach(d => {
      eventsBreakdown[d.eventType] = (eventsBreakdown[d.eventType] || 0) + 1;
    });

    return {
      totalRegisteredWebhooks: this.webhooks.size,
      totalDeliveries,
      successfulDeliveries: successful,
      failedDeliveries: failed,
      successRate: totalDeliveries > 0 ? Number(((successful / totalDeliveries) * 100).toFixed(2)) : 100,
      averageDurationMs: avgLatency,
      eventsBreakdown,
    };
  }
}

export const createWebhookService = (logger, requestWebhook, options) =>
  new WebhookService(logger, requestWebhook, options);

/**
 * Fire webhooks for a given event. Convenience function that
 * creates a temporary service instance and dispatches the event.
 */
export const fireWebhooks = async (eventType, eventData, logger = console) => {
  const service = createWebhookService(logger);
  return service.dispatchEvent(eventType, eventData);
};
