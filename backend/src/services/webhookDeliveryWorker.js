// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

import { emailNotifications } from '../../email.js';

const WEBHOOK_DISABLE_ALERT_TITLE = 'Webhook automatically disabled';

function parseJson(value) {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

export class WebhookDeliveryWorker {
  constructor({ db, webhookService, logger = console, now = () => new Date(), leaseMs = 60_000 }) {
    if (!db || !webhookService) {
      throw new Error('A database and webhook service are required for the webhook worker');
    }
    this.db = db;
    this.webhookService = webhookService;
    this.logger = logger;
    this.now = now;
    this.leaseMs = leaseMs;
    this.running = false;
  }

  async claimNext() {
    const now = this.now();
    return this.db.transaction(async (trx) => {
      let query = trx('webhook_outbox')
        .where((builder) => {
          builder
            .where((pending) => pending.where('status', 'pending').andWhere('next_attempt_at', '<=', now))
            .orWhere((expired) => expired.where('status', 'processing').andWhere('lease_until', '<=', now));
        })
        .orderBy('created_at', 'asc');

      const client = this.db.client.config.client;
      if (client === 'pg' || client === 'postgres' || client === 'postgresql') {
        query = query.forUpdate().skipLocked();
      }

      const record = await query.first();
      if (!record) return null;

      const attempt = record.status === 'pending' ? record.attempts + 1 : record.attempts;
      await trx('webhook_outbox').where({ id: record.id }).update({
        status: 'processing',
        attempts: attempt,
        lease_until: new Date(now.getTime() + this.leaseMs),
        updated_at: now,
      });

      return {
        ...record,
        attempts: attempt,
        event_data: parseJson(record.event_data),
        created_at: new Date(record.created_at),
      };
    });
  }

  async processOne() {
    if (this.running) return false;
    this.running = true;
    try {
      await this.pruneExpired();
      const record = await this.claimNext();
      if (!record) return false;

      const webhook = this.webhookService.getWebhook(record.webhook_id);
      if (!webhook || !webhook.active) {
        const error = webhook ? 'Webhook is inactive' : 'Webhook configuration no longer exists';
        await this.finish(record, 'failed', error);
        return true;
      }

      const result = await this.webhookService.deliverWebhook(
        webhook,
        record.event_type,
        record.event_data,
        record.attempts,
        record.id,
        record.created_at.toISOString(),
      );

      if (result.status === 'success') {
        this.webhookService.noteDeliverySuccess(webhook.id);
        await this.finish(record, 'delivered', null);
        return true;
      }

      const retryable = result.failureType === 'transient'
        && record.attempts < this.webhookService.maxRetries;
      if (retryable) {
        const nextAttemptAt = new Date(
          this.now().getTime() + this.webhookService.computeRetryDelay(record.attempts, result.retryAfter),
        );
        await this.db('webhook_outbox').where({ id: record.id }).update({
          status: 'pending',
          next_attempt_at: nextAttemptAt,
          lease_until: null,
          last_error: result.error,
          updated_at: this.now(),
        });
        return true;
      }

      const disabled = this.webhookService.noteDeliveryFailure(
        webhook.id,
        result.error,
        result.failureType,
      );
      await this.finish(record, 'failed', result.error);
      if (disabled) await this.notifyDisabledWebhook(webhook, result.error);
      return true;
    } finally {
      this.running = false;
    }
  }

  async finish(record, status, error) {
    await this.db('webhook_outbox').where({ id: record.id }).update({
      status,
      lease_until: null,
      last_error: error,
      updated_at: this.now(),
    });
  }

  async notifyDisabledWebhook(webhook, error) {
    const alert = {
      title: WEBHOOK_DISABLE_ALERT_TITLE,
      level: 'ERROR',
      message: `Webhook ${webhook.id} (${webhook.url}) was disabled after consecutive failures.`,
      details: error,
    };
    this.logger.error({ webhookId: webhook.id, url: webhook.url, error }, alert.title);

    if (!process.env.ADMIN_EMAIL) return;
    try {
      await emailNotifications.sendAdminAlert(
        process.env.ADMIN_EMAIL,
        alert,
        process.env.DASHBOARD_URL || '',
      );
    } catch (notificationError) {
      this.logger.error(
        { webhookId: webhook.id, error: notificationError.message },
        'Failed to send webhook disable alert',
      );
    }
  }

  async pruneExpired() {
    const cutoff = new Date(this.now().getTime() - this.webhookService.deliveryTtlMs);
    await this.db('webhook_deliveries').where('timestamp', '<', cutoff).del();
    await this.db('webhook_outbox')
      .whereIn('status', ['delivered', 'failed'])
      .where('created_at', '<', cutoff)
      .del();
  }
}
