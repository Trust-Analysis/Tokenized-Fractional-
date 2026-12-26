// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

/**
 * src/server.js — application entry point.
 * Imports the configured Express app, initialises optional services,
 * and starts listening on PORT.
 */

import { app, initializeApp } from './app.js';
import { logger } from './services/logger.js';
import { PORT, NODE_ENV } from './config.js';
import { onBackgroundError } from './utils/backgroundTask.js';

// Initialise the app (database, services, etc.)
await initializeApp();

// Initialise Redis cache client when not running tests
if (NODE_ENV !== 'test') {
  // The API runs without Redis (cache misses fall through to the store), so a
  // failure here is a degraded mode to report, not a reason to exit.
  import('../cache.js')
    .then(({ initClient }) => initClient())
    .catch(onBackgroundError('cache.init', { log: logger, context: { degraded: 'redis-cache-disabled' } }));
}

app.listen(PORT, () => {
  logger.info({ port: PORT }, 'RWA Off-chain Metadata Backend started');
});
