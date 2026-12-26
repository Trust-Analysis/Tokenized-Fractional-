// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

import { Router } from 'express';
import { WEBHOOK_EVENTS } from '../services/webhookService.js';

export function createWebhookRoutes(webhookService, logger, adminAuthMiddleware) {
  if (typeof adminAuthMiddleware !== 'function') {
    throw new Error('adminAuthMiddleware is required to create webhook routes');
  }

  const router = Router();

  // Public webhook event types endpoint
  router.get('/events', (_req, res) => {
    res.json({
      events: [
        { type: 'asset.created', description: 'Triggered when a new RWA asset is registered' },
        { type: 'asset.updated', description: 'Triggered when asset metadata is modified' },
        { type: 'asset.deleted', description: 'Triggered when an asset is removed' },
        { type: 'asset.approved', description: 'Triggered when an asset is verified/approved' },
        { type: 'transaction.created', description: 'Triggered when a share purchase transaction is initiated' },
        { type: 'transaction.completed', description: 'Triggered when a purchase transaction settles on chain' },
        { type: 'transaction.failed', description: 'Triggered when a transaction fails' },
        { type: 'user.action', description: 'Triggered on key user activities' },
        { type: 'custom.event', description: 'Custom user-defined business events' },
        { type: '*', description: 'Subscribe to all events' },
      ],
    });
  });

  // Protected endpoints below (Admin or Auth required)
  const authGuard = adminAuthMiddleware;

  router.post('/', authGuard, (req, res) => {
    try {
      const { url, secret, eventTypes, events, description, encrypted, ownerEmail } = req.body;
      const subscriptions = eventTypes || events;
      if (!Array.isArray(subscriptions) || subscriptions.length === 0) {
        return res.status(400).json({ error: 'events must be a non-empty array' });
      }
      const validEvents = new Set([...Object.values(WEBHOOK_EVENTS), '*']);
      const invalid = subscriptions.filter((event) => !validEvents.has(event));
      if (invalid.length > 0) {
        return res.status(400).json({ error: `Invalid events: ${invalid.join(', ')}` });
      }
      const webhook = webhookService.registerWebhook({
        url,
        secret,
        eventTypes: subscriptions,
        description,
        encrypted,
        ownerEmail,
      });
      res.status(201).json({ ...webhook, events: webhook.eventTypes });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.get('/', authGuard, (_req, res) => {
    res.json(webhookService.listWebhooks());
  });

  router.get('/analytics', authGuard, async (_req, res) => {
    try {
      res.json(await webhookService.getAnalytics());
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.get('/:id', authGuard, (req, res) => {
    const webhook = webhookService.getWebhook(req.params.id);
    if (!webhook) {
      return res.status(404).json({ error: 'Webhook not found' });
    }
    res.json(webhookService.toPublicWebhook(webhook));
  });

  router.patch('/:id', authGuard, (req, res) => {
    try {
      const updates = req.body.events
        ? { ...req.body, eventTypes: req.body.events }
        : req.body;
      const updated = webhookService.updateWebhook(req.params.id, updates);
      res.json({ ...webhookService.toPublicWebhook(updated), events: updated.eventTypes });
    } catch (err) {
      res.status(err.message === 'Webhook not found' ? 404 : 400).json({ error: err.message });
    }
  });

  router.post('/:id/enable', authGuard, (req, res) => {
    try {
      const updated = webhookService.enableWebhook(req.params.id);
      res.json(webhookService.toPublicWebhook(updated));
    } catch (err) {
      res.status(err.message === 'Webhook not found' ? 404 : 400).json({ error: err.message });
    }
  });

  router.post('/:id/rotate-secret', authGuard, (req, res) => {
    try {
      const rotated = webhookService.rotateSecret(req.params.id);
      res.json(rotated);
    } catch (err) {
      res.status(err.message === 'Webhook not found' ? 404 : 400).json({ error: err.message });
    }
  });

  router.delete('/:id', authGuard, (req, res) => {
    try {
      webhookService.deleteWebhook(req.params.id);
      res.json({ success: true, message: 'Webhook deleted' });
    } catch (err) {
      res.status(404).json({ error: err.message });
    }
  });

  router.post('/:id/test', authGuard, async (req, res) => {
    try {
      const result = await webhookService.sendTestWebhook(req.params.id);
      res.status(202).json({ success: true, delivery: result });
    } catch (err) {
      res.status(err.message === 'Webhook not found' ? 404 : 500).json({ error: err.message });
    }
  });

  router.get('/:id/deliveries', authGuard, async (req, res) => {
    try {
      const deliveries = await webhookService.getDeliveries(req.params.id);
      res.json({ deliveries });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/deliveries/:deliveryId/replay', authGuard, async (req, res) => {
    try {
      const result = await webhookService.replayDelivery(req.params.deliveryId);
      res.json({ success: true, delivery: result });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  return router;
}
