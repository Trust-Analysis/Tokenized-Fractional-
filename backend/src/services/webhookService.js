// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

import { createHmac, createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'crypto';
import { parseWebhookUrl, postWebhook } from '../utils/safeWebhookRequest.js';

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
  constructor(logger = console, requestWebhook = postWebhook) {
    this.logger = logger;
    this.requestWebhook = requestWebhook;
    this.webhooks = new Map(); // id -> webhook config
    this.deliveries = new Map(); // deliveryId -> delivery log
    this.maxRetries = 5;
    this.maxDeliveryLogs = Number(process.env.WEBHOOK_MAX_DELIVERY_LOGS || 500);
    this.secretEncryptionKey = process.env.WEBHOOK_SECRET_ENCRYPTION_KEY || "";
  }

  /**
   * Register a new webhook endpoint.
   */
  registerWebhook({ url, secret, eventTypes = [], ipWhitelist = [], description = '', encrypted = false }) {
    parseWebhookUrl(url);

    const id = randomUUID();
    const webhookSecret = secret || randomBytes(32).toString('hex');
    const webhook = {
      id,
      url,
      secret: webhookSecret,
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
    const updated = {
      ...webhook,
      secret: newSecret,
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

    const updated = {
      ...webhook,
      ...updates,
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
   * Verify payload signature.
   */
  verifySignature(payloadString, signature, secret) {
    const expected = this.generateSignature(payloadString, secret);
    return expected === signature;
  }

  /**
   * Encrypt payload using AES-256-GCM.
   */
  encryptPayload(payloadObj, secretHex) {
    const key = Buffer.from(secretHex.slice(0, 64).padEnd(64, '0'), 'hex').subarray(0, 32);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    
    let encrypted = cipher.update(JSON.stringify(payloadObj), 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const authTag = cipher.getAuthTag().toString('hex');

    return {
      iv: iv.toString('hex'),
      authTag,
      data: encrypted,
    };
  }

  /**
   * Decrypt AES-256-GCM encrypted payload.
   */
  decryptPayload(encryptedObj, secretHex) {
    const key = Buffer.from(secretHex.slice(0, 64).padEnd(64, '0'), 'hex').subarray(0, 32);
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
      payload = this.encryptPayload(payload, webhook.secret);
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

      if (response.ok) {
        deliveryLog.status = 'success';
        this.deliveries.set(logId, deliveryLog);
        this.enforceDeliveryRetention();
        this.logger.info({ webhookId: webhook.id, eventId, attempt }, 'Webhook delivery succeeded');
        return deliveryLog;
      } else {
        throw new Error(`HTTP status ${response.status}`);
      }
    } catch (err) {
      deliveryLog.durationMs = Date.now() - startTime;
      deliveryLog.status = 'failed';
      deliveryLog.error = err.message;
      this.deliveries.set(logId, deliveryLog);
      this.enforceDeliveryRetention();

      this.logger.warn({ webhookId: webhook.id, eventId, attempt, error: err.message }, 'Webhook delivery attempt failed');

      // Retry with exponential backoff if attempt < maxRetries
      if (attempt < this.maxRetries) {
        const delayMs = Math.min(100 * Math.pow(2, attempt), 2000);
        await new Promise(res => setTimeout(res, delayMs));
        return this.deliverWebhook(webhook, eventType, eventData, attempt + 1, eventId, timestamp);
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

export const createWebhookService = (logger) => new WebhookService(logger);

/**
 * Fire webhooks for a given event. Convenience function that
 * creates a temporary service instance and dispatches the event.
 */
export const fireWebhooks = async (eventType, eventData, logger = console) => {
  const service = createWebhookService(logger);
  return service.dispatchEvent(eventType, eventData);
};
