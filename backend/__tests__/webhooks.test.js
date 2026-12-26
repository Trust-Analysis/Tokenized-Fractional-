// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { createWebhookService, WEBHOOK_EVENTS } from '../src/services/webhookService.js';
import { createWebhookRoutes } from '../src/routes/webhooks.js';
import { parseWebhookUrl, resolveWebhookTarget } from '../src/utils/safeWebhookRequest.js';
import express from 'express';
import request from 'supertest';

describe('Enterprise Webhook System (#291)', () => {
  let webhookService;
  let mockLogger;
  let mockAuth;
  let app;

  beforeEach(() => {
    mockLogger = {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    };
    mockAuth = jest.fn((_req, _res, next) => next());
    webhookService = createWebhookService(mockLogger);
    app = express();
    app.use(express.json());
    app.use('/api/v1/webhooks', createWebhookRoutes(webhookService, mockLogger, mockAuth));
  });

  describe('Webhook Registration & Secret Management', () => {
    it('registers a webhook with auto-generated secret and signature', () => {
      const webhook = webhookService.registerWebhook({
        url: 'https://example.com/webhook',
        eventTypes: [WEBHOOK_EVENTS.ASSET_CREATED],
        description: 'Test Receiver',
      });

      expect(webhook.id).toBeDefined();
      expect(webhook.url).toBe('https://example.com/webhook');
      expect(webhook.secret).toHaveLength(64);
      expect(webhook.eventTypes).toContain(WEBHOOK_EVENTS.ASSET_CREATED);
    });

    it('validates URL format during registration', () => {
      expect(() => {
        webhookService.registerWebhook({ url: 'invalid-url' });
      }).toThrow('Webhook URL must be a valid absolute URL');
    });

    it.each([
      'file:///etc/passwd',
      'http://localhost/hook',
      'https://user:pass@example.com/hook',
      'http://127.0.0.1/hook',
        'http://[::1]/hook',
      ])('rejects unsafe webhook URL %s', url => {
        expect(() => parseWebhookUrl(url)).toThrow();
    });

    it('rejects a hostname if any DNS answer is non-public', async () => {
      await expect(resolveWebhookTarget(
        'https://hooks.example.com/events',
        async () => [
          { address: '203.0.113.10', family: 4 },
          { address: '10.0.0.4', family: 4 },
        ],
      )).rejects.toThrow('non-public IP');
    });

    it('pins public DNS results to one validated address', async () => {
      const target = await resolveWebhookTarget(
        'https://hooks.example.com/events',
        async () => [{ address: '8.8.8.8', family: 4 }],
      );

      expect(target.address).toBe('8.8.8.8');
      expect(target.family).toBe(4);
    });

    it('generates and verifies HMAC-SHA256 signatures correctly', () => {
      const secret = 'super-secret-key';
      const payload = JSON.stringify({ event: 'asset.created', data: { id: 'asset-1' } });
      const signature = webhookService.generateSignature(payload, secret);

      expect(signature).toBeDefined();
      const isValid = webhookService.verifySignature(payload, `sha256=${signature}`, secret);
      expect(isValid).toBe(true);
    });

    it('rejects signatures with wrong length, wrong prefix, or non-hex input (#1168)', () => {
      const secret = 'super-secret-key';
      const payload = JSON.stringify({ event: 'asset.created', data: { id: 'asset-1' } });
      const signature = webhookService.generateSignature(payload, secret);

      // Missing or wrong prefix
      expect(webhookService.verifySignature(payload, signature, secret)).toBe(false);
      expect(webhookService.verifySignature(payload, `sha1=${signature}`, secret)).toBe(false);
      expect(webhookService.verifySignature(payload, 'sha256=', secret)).toBe(false);
      expect(webhookService.verifySignature(payload, null, secret)).toBe(false);

      // Wrong length
      expect(webhookService.verifySignature(payload, 'sha256=deadbeef', secret)).toBe(false);
      expect(webhookService.verifySignature(payload, `sha256=${signature}00`, secret)).toBe(false);
      expect(
        webhookService.verifySignature(payload, `sha256=${signature.slice(0, 62)}`, secret),
      ).toBe(false);

      // Non-hex input (including odd length and non-hex chars)
      expect(webhookService.verifySignature(payload, `sha256=${'z'.repeat(64)}`, secret)).toBe(false);
      expect(
        webhookService.verifySignature(payload, `sha256=${signature.slice(0, 62)}zz`, secret),
      ).toBe(false);
      expect(
        webhookService.verifySignature(payload, `sha256=${signature.slice(0, 63)}`, secret),
      ).toBe(false);

      // Wrong secret or tampered payload
      expect(webhookService.verifySignature(payload, `sha256=${signature}`, 'wrong-secret')).toBe(false);
      expect(webhookService.verifySignature('{"tampered":true}', `sha256=${signature}`, secret)).toBe(
        false,
      );
    });

    it('encrypts and decrypts payload using AES-256-GCM', () => {
      const secret = 'a'.repeat(64); // 64 hex characters
      const data = { hello: 'world', assetId: 'rwa-100' };

      const encrypted = webhookService.encryptPayload(data, secret);
      expect(encrypted.iv).toBeDefined();
      expect(encrypted.authTag).toBeDefined();
      expect(encrypted.salt).toBeDefined();

      const decrypted = webhookService.decryptPayload(encrypted, secret);
      expect(decrypted).toEqual(data);
    });

    it('supports short, non-hex, and unicode secrets via HKDF + salt (#1169)', () => {
      const data = { event: 'asset.approved', amount: 42 };
      const secrets = [
        'abc123',
        'non-hex-secret-with-symbols!@#',
        '🔐秘密のウェブフックキー-unicode!',
      ];

      secrets.forEach((secret) => {
        const encryptedA = webhookService.encryptPayload(data, secret);
        const encryptedB = webhookService.encryptPayload(data, secret);

        expect(encryptedA.salt).toBeDefined();
        expect(encryptedA.salt).not.toBe(encryptedB.salt);
        expect(encryptedA.data).not.toBe(encryptedB.data);
        expect(webhookService.decryptPayload(encryptedA, secret)).toEqual(data);
        expect(webhookService.decryptPayload(encryptedB, secret)).toEqual(data);
        expect(() => webhookService.decryptPayload(encryptedA, `${secret}-wrong`)).toThrow();
      });
    });

    it('enforces minimum secret entropy on registration and stores a per-webhook salt (#1169)', () => {
      expect(() =>
        webhookService.registerWebhook({ url: 'https://example.com/hook', secret: 'abc123' }),
      ).toThrow();
      expect(() =>
        webhookService.registerWebhook({ url: 'https://example.com/hook', secret: 'a'.repeat(32) }),
      ).toThrow();
      expect(() =>
        webhookService.registerWebhook({ url: 'https://example.com/hook', secret: 'short-non-hex' }),
      ).toThrow();

      const hookA = webhookService.registerWebhook({
        url: 'https://example.com/hook-a',
        secret: 'non-hex-webhook-secret-with-32-bytes!',
        encrypted: true,
      });
      const hookB = webhookService.registerWebhook({
        url: 'https://example.com/hook-b',
        secret: 'non-hex-webhook-secret-with-32-bytes!',
        encrypted: true,
      });

      expect(hookA.salt).toHaveLength(32);
      expect(hookB.salt).toHaveLength(32);
      expect(hookA.salt).not.toBe(hookB.salt);
    });
  });

  describe('REST Webhook Endpoints', () => {
    it('POST /api/v1/webhooks registers a webhook via API', async () => {
      const res = await request(app)
        .post('/api/v1/webhooks')
        .send({
          url: 'https://hooks.slack.com/services/123',
          eventTypes: ['*'],
          description: 'Slack Receiver',
        });

      expect(res.status).toBe(201);
      expect(res.body.id).toBeDefined();
      expect(res.body.url).toBe('https://hooks.slack.com/services/123');
    });

    it('GET /api/v1/webhooks lists all registered webhooks', async () => {
      webhookService.registerWebhook({ url: 'https://example.com/1' });
      webhookService.registerWebhook({ url: 'https://example.com/2' });

      const res = await request(app).get('/api/v1/webhooks');
      expect(res.status).toBe(200);
      expect(res.body.webhooks.length).toBe(2);
    });

    it('GET /api/v1/webhooks/analytics provides monitoring metrics', async () => {
      const res = await request(app).get('/api/v1/webhooks/analytics');
      expect(res.status).toBe(200);
      expect(res.body.successRate).toBeDefined();
      expect(res.body.totalRegisteredWebhooks).toBeDefined();
    });

    it('POST /api/v1/webhooks/:id/test sends a test webhook', async () => {
      const webhook = webhookService.registerWebhook({ url: 'https://httpbin.org/post' });

      webhookService.requestWebhook = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: () => Promise.resolve('{"status": "received"}'),
      });

      const res = await request(app).post(`/api/v1/webhooks/${webhook.id}/test`);
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.delivery.status).toBe('success');
    });

    it('throws when createWebhookRoutes(service, logger) is called without auth (#1172)', () => {
      expect(() => createWebhookRoutes(webhookService, mockLogger)).toThrow();
      expect(() => createWebhookRoutes(webhookService)).toThrow();
      expect(() => createWebhookRoutes(webhookService, mockLogger, null)).toThrow();
    });

    it('blocks protected routes when adminAuthMiddleware rejects requests (#1172)', async () => {
      const strictApp = express();
      strictApp.use(express.json());
      const denyAuth = (_req, res) => res.status(401).json({ error: 'Unauthorized' });
      strictApp.use('/api/v1/webhooks', createWebhookRoutes(webhookService, mockLogger, denyAuth));

      const eventsRes = await request(strictApp).get('/api/v1/webhooks/events');
      expect(eventsRes.status).toBe(200);

      const listRes = await request(strictApp).get('/api/v1/webhooks');
      expect(listRes.status).toBe(401);

      const createRes = await request(strictApp)
        .post('/api/v1/webhooks')
        .send({ url: 'https://example.com/hook' });
      expect(createRes.status).toBe(401);
    });
  });

  describe('Webhook Delivery Retries, Redirects & Backoff (#1171)', () => {
    it.each([400, 401, 403, 404, 410])(
      'does not retry permanent %i 4xx responses',
      async (statusCode) => {
        const sleepMock = jest.fn().mockResolvedValue(undefined);
        const requestMock = jest.fn().mockResolvedValue({
          ok: false,
          status: statusCode,
          headers: {},
          text: () => Promise.resolve('client error'),
        });
        const svc = createWebhookService(mockLogger, requestMock, { sleep: sleepMock });
        const webhook = svc.registerWebhook({ url: 'https://example.com/hook', eventTypes: ['*'] });

        const result = await svc.deliverWebhook(webhook, 'asset.created', { id: '1' });

        expect(result.status).toBe('failed');
        expect(result.statusCode).toBe(statusCode);
        expect(requestMock).toHaveBeenCalledTimes(1);
        expect(requestMock).toHaveBeenCalledWith(
          'https://example.com/hook',
          expect.objectContaining({ redirect: 'manual' }),
        );
        expect(sleepMock).not.toHaveBeenCalled();
      },
    );

    it.each([408, 429, 500, 503])('retries transient %i responses until success', async (statusCode) => {
      const sleepMock = jest.fn().mockResolvedValue(undefined);
      const requestMock = jest
        .fn()
        .mockResolvedValueOnce({
          ok: false,
          status: statusCode,
          headers: {},
          text: () => Promise.resolve('temporary failure'),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: {},
          text: () => Promise.resolve('ok'),
        });
      const svc = createWebhookService(mockLogger, requestMock, {
        sleep: sleepMock,
        random: () => 0.5,
      });
      const webhook = svc.registerWebhook({ url: 'https://example.com/hook', eventTypes: ['*'] });

      const result = await svc.deliverWebhook(webhook, 'asset.created', { id: '1' });

      expect(result.status).toBe('success');
      expect(requestMock).toHaveBeenCalledTimes(2);
      expect(sleepMock).toHaveBeenCalledTimes(1);
    });

    it('honors Retry-After header on 429 and 503 responses (capped at maxBackoffMs)', async () => {
      const sleepMock = jest.fn().mockResolvedValue(undefined);
      const requestMock = jest
        .fn()
        .mockResolvedValueOnce({
          ok: false,
          status: 429,
          headers: { 'Retry-After': '12' },
          text: () => Promise.resolve('rate limited'),
        })
        .mockResolvedValueOnce({
          ok: false,
          status: 503,
          headers: { get: (name) => (name.toLowerCase() === 'retry-after' ? '999999' : null) },
          text: () => Promise.resolve('unavailable'),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: {},
          text: () => Promise.resolve('ok'),
        });
      const svc = createWebhookService(mockLogger, requestMock, { sleep: sleepMock });
      const webhook = svc.registerWebhook({ url: 'https://example.com/hook', eventTypes: ['*'] });

      const result = await svc.deliverWebhook(webhook, 'asset.created', { id: '1' });

      expect(result.status).toBe('success');
      expect(sleepMock).toHaveBeenNthCalledWith(1, 12_000);
      expect(sleepMock).toHaveBeenNthCalledWith(2, 1_800_000);
    });

    it('sets redirect: manual and treats redirect responses as non-retryable failures', async () => {
      const sleepMock = jest.fn().mockResolvedValue(undefined);
      const requestMock = jest.fn().mockResolvedValue({
        ok: false,
        status: 302,
        headers: { location: 'http://127.0.0.1/admin' },
        text: () => Promise.resolve(''),
      });
      const svc = createWebhookService(mockLogger, requestMock, { sleep: sleepMock });
      const webhook = svc.registerWebhook({ url: 'https://example.com/hook', eventTypes: ['*'] });

      const result = await svc.deliverWebhook(webhook, 'asset.created', { id: '1' });

      expect(result.status).toBe('failed');
      expect(result.statusCode).toBe(302);
      expect(result.error).toMatch(/redirect/i);
      expect(requestMock).toHaveBeenCalledTimes(1);
      expect(requestMock).toHaveBeenCalledWith(
        'https://example.com/hook',
        expect.objectContaining({ redirect: 'manual' }),
      );
      expect(sleepMock).not.toHaveBeenCalled();
    });

    it('uses a longer capped backoff schedule (1m, 5m, 30m) with jitter', () => {
      const svcLow = createWebhookService(mockLogger, undefined, { random: () => 0 });
      const svcHigh = createWebhookService(mockLogger, undefined, { random: () => 0.9999 });

      expect(svcLow.computeRetryDelay(1)).toBe(30_000);
      expect(svcHigh.computeRetryDelay(1)).toBe(60_000);

      expect(svcLow.computeRetryDelay(2)).toBe(150_000);
      expect(svcHigh.computeRetryDelay(2)).toBe(300_000);

      expect(svcLow.computeRetryDelay(3)).toBe(900_000);
      expect(svcHigh.computeRetryDelay(3)).toBe(1_800_000);

      // Capped at 30m for later retries
      expect(svcHigh.computeRetryDelay(4)).toBe(1_800_000);
    });
  });

  describe('Webhook delivery idempotency', () => {
    it('keeps the event ID stable across retries and increments only the attempt', async () => {
      const webhook = webhookService.registerWebhook({
        url: 'https://example.com/webhook',
        eventTypes: [WEBHOOK_EVENTS.ASSET_CREATED],
      });

      webhookService.requestWebhook = jest.fn()
        .mockResolvedValueOnce({ ok: false, status: 500, text: () => Promise.resolve('') })
        .mockResolvedValue({ ok: true, status: 200, text: () => Promise.resolve('ok') });

      const result = await webhookService.deliverWebhook(
        webhook,
        WEBHOOK_EVENTS.ASSET_CREATED,
        { contractId: 'C1' },
      );

      expect(result.status).toBe('success');
      expect(webhookService.requestWebhook).toHaveBeenCalledTimes(2);

      const calls = webhookService.requestWebhook.mock.calls;
      const payloads = calls.map(([, options]) => JSON.parse(options.body));
      const headers = calls.map(([, options]) => options.headers);

      expect(payloads[0].event_id).toBeDefined();
      expect(payloads[0].id).toBe(payloads[0].event_id);
      expect(payloads[1].event_id).toBe(payloads[0].event_id);
      expect(payloads[1].timestamp).toBe(payloads[0].timestamp);
      expect(payloads.map(p => p.attempt)).toEqual([1, 2]);

      expect(headers[0]['X-Webhook-Delivery']).toBe(payloads[0].event_id);
      expect(headers[1]['X-Webhook-Delivery']).toBe(payloads[0].event_id);
      expect(headers[0]['X-Webhook-Event-ID']).toBe(payloads[0].event_id);
      expect(headers.map(h => h['X-Webhook-Attempt'])).toEqual(['1', '2']);
      expect(Array.from(webhookService.deliveries.values()).map(d => d.attempt)).toEqual([1, 2]);
    });
  });
});
