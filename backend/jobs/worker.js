// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

/**
 * Background job Worker process (Issue #569).
 *
 * Run as a dedicated process so heavy tasks (email dispatch, price aggregation,
 * etc.) never block the main API event loop:
 *
 *   node jobs/worker.js
 *
 * Gracefully shuts down on SIGTERM/SIGINT so in-flight jobs are not lost.
 */

import { Worker } from 'bullmq';
import { getConnection, initQueueScheduler, JOB_NAMES, QUEUE_NAME } from './queue.js';
import { processEmailJob } from './processEmail.js';
import { NODE_ENV } from '../src/config.js';
import { closeDatabase, initDatabase } from '../src/services/database.js';
import { createWebhookService } from '../src/services/webhookService.js';
import { WebhookDeliveryWorker } from '../src/services/webhookDeliveryWorker.js';

const conn = getConnection();

async function start() {
  const db = await initDatabase(NODE_ENV);
  const webhookService = createWebhookService(console, undefined, { db, persistWebhooks: true });
  const webhookDeliveryWorker = new WebhookDeliveryWorker({ db, webhookService });
  const webhookPollInterval = setInterval(() => {
    webhookDeliveryWorker.processOne().catch((error) => {
      // eslint-disable-next-line no-console
      console.error('[worker] webhook delivery processing failed:', error.message);
    });
  }, Number(process.env.WEBHOOK_WORKER_POLL_INTERVAL_MS || 1000));

  let emailWorker = null;
  if (conn) {
    initQueueScheduler();
    emailWorker = new Worker(
      QUEUE_NAME,
      async (job) => {
        switch (job.name) {
          case JOB_NAMES.EMAIL:
            return processEmailJob(job);
          default:
            throw new Error(`Unknown job name: ${job.name}`);
        }
      },
      {
        connection: conn,
        concurrency: Number(process.env.WORKER_CONCURRENCY || 5),
        limiter: {
          max: Number(process.env.WORKER_RATE_LIMIT_MAX || 20),
          duration: Number(process.env.WORKER_RATE_LIMIT_DURATION || 1000),
        },
      },
    );

    emailWorker.on('completed', (job) => {
      // eslint-disable-next-line no-console
      console.log(`[worker] completed ${job.name} ${job.id}`);
    });
    emailWorker.on('failed', (job, err) => {
      // eslint-disable-next-line no-console
      console.error(`[worker] failed ${job?.name} ${job?.id}:`, err.message);
    });
    emailWorker.on('error', (err) => {
      // eslint-disable-next-line no-console
      console.error('[worker] error:', err.message);
    });
  } else {
    // eslint-disable-next-line no-console
    console.warn('[worker] REDIS_URL not configured — email jobs remain inline; webhook outbox worker is running.');
  }

  const shutdown = async () => {
    // eslint-disable-next-line no-console
    console.log('[worker] shutting down…');
    clearInterval(webhookPollInterval);
    if (emailWorker) await emailWorker.close();
    if (conn) await conn.quit();
    await closeDatabase();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  return { emailWorker, webhookDeliveryWorker };
}

start().catch((error) => {
  // eslint-disable-next-line no-console
  console.error('[worker] startup failed:', error.message);
  process.exitCode = 1;
});