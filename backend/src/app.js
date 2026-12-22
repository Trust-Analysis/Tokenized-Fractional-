// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

/**
 * src/app.js — Express application factory.
 * Creates and configures the app but does NOT start the HTTP server.
 * This separation makes the app straightforward to test without binding ports.
 */

import 'dotenv/config';

import express from 'express';
import pinoHttp from 'pino-http';
import swaggerUi from 'swagger-ui-express';
import swaggerJSDoc from 'swagger-jsdoc';
import { validateEnv } from '../env.js';

import {
  REDIS_URL,
  DEPLOYMENT_COLOR,
  SERVICE_NAME,
  BUILD_ID,
  NODE_ENV,
  TRUST_PROXY,
} from './config.js';
import { logger, runWithRequestContext } from '../logger.js';
import {
  initErrorTracking,
  installErrorTrackingRequestScope,
  captureException,
  reportError,
} from './services/errorTracking.js';
import { apiLimiter } from './middleware/rateLimiter.js';
import { configureAdminAuth, createAdminAuth, adminAuth as legacyAdminAuth } from './middleware/auth.js';
import {
  createTieredRateLimiter,
  createGraphQLRateLimiter,
  initializeRedisLimiter,
  closeRedisLimiter,
  extractWalletMiddleware,
} from './middleware/tieredRateLimiter.js';
import {
  createEndpointRateLimiter,
  initializeEndpointLimiter,
  closeEndpointLimiter,
} from './middleware/endpointRateLimiter.js';
import {
  createIPAccessControl,
  initializeIPAccessControl,
  closeIPAccessControl,
  addToWhitelist,
  removeFromWhitelist,
  addToBlacklist,
  removeFromBlacklist,
  setWhitelistEnabled,
  getWhitelist,
  getBlacklist,
  isWhitelistEnabled,
} from './middleware/ipAccessControl.js';
import { createSecurityHeadersMiddleware } from './middleware/securityHeaders.js';
import { requireSanitization } from './middleware/sanitizationMiddleware.js';
import { v1 } from './routes/rwa.js';
import { swaggerSpec } from '../docs.js';
import { initDatabase, getDatabase, checkDatabaseHealth } from './services/database.js';
import { getSqlInjectionGuard, getSqlInjectionBlockPolicy, sqlInjectionGuardMiddleware, createSqlInjectionGuardRoutes } from './services/sqlInjectionGuard.js';
import { createApiKeyService } from './services/apiKeyService.js';
import { createApiKeysRouter } from './routes/apiKeys.js';
import { createTransactionService } from './services/transactionService.js';
import { createAnalyticsRoutes } from './routes/analytics.js';
import { createPurchaseRoutes } from './routes/purchases.js';
import { createPriceHistoryHandler } from './routes/priceHistory.js';
import { createRateLimitingRoutes } from './routes/rateLimiting.js';
import { createFederatedGraphQLServer } from './federation/gateway.js';
import * as dataService from './services/dataService.js';
import { partialResponseMiddleware } from './middleware/partialResponse.js';
import { configureWebhookService, createWebhookService } from './services/webhookService.js';
import { createWebhookRoutes } from './routes/webhooks.js';
import { createFlashLoanProtectionService } from './services/flashLoanProtectionService.js';
import { createFlashLoanProtectionRoutes } from './routes/flashLoanProtection.js';
import { createGraphQLPlaygroundSecurityMiddleware } from '../graphql.js';
import { createApiMonitoringRoutes } from './routes/apiMonitoring.js';
import { createIPAccessRoutes } from './routes/ipAccess.js';
import { createStatementRoutes } from './routes/statements.js';
import { createAdminConfigRoutes } from './routes/adminConfig.js';
import { createBackupRoutes } from './routes/backups.js';
import * as backupService from './services/backupService.js';
import { createOAuthRouter } from './routes/oauthRoutes.js';
import { createRateLimitAdminRoutes } from './routes/rateLimitAdmin.js';
import { RateLimiterService } from './services/rateLimiterService.js';
import { createTimeWindowRoutes } from './routes/timeWindows.js';
import { TimeWindowService } from './services/timeWindowService.js';
import { requestLogger } from './middleware/requestLogger.js';
import { createClientIpMiddleware } from './utils/clientIp.js';
import { isValidRequestId, newId } from './utils/id.js';
import {
  createProblemDetailsInterceptor,
  problemDetailsNotFoundHandler,
  problemDetailsErrorHandler,
} from './middleware/problemDetails.js';
import { stitchingMetrics, getSchemaVersion, stitchingConfig } from '../graphql-stitching.js';
import {
  metricsMiddleware,
  metricsHandler,
  metricsAuthMiddleware,
  setMetricsApiKeyService,
  setMetricsTransactionService,
} from './services/metricsService.js';

validateEnv();

// ── Error tracking (issue #703) ───────────────────────────────────────────────
// Opt-in via SENTRY_DSN. See docs/OBSERVABILITY.md for the alerting setup and
// the elk/ log pipeline that complements it.
initErrorTracking();

// ── App factory ───────────────────────────────────────────────────────────────
export const app = express();

// Proxy trust must be configured before any middleware reads req.ip. The value
// is an exact hop count or an explicit proxy IP/CIDR list — never blanket trust.
app.set('trust proxy', TRUST_PROXY);

// Store for initialized services
let apiKeyService = null;
let adminAuth = legacyAdminAuth;
let apiKeysRouter = null;
let transactionService = null;
let analyticsRoutes = null;
let purchasesRoutes = null;
let priceHistoryHandler = null;
let rateLimitingRoutes = null;
let webhookService = null;
let webhookRoutes = null;
const flashLoanProtectionService = null;
const flashLoanProtectionRoutes = null;
let ipAccessRoutes = null;
let adminConfigRoutes = null;
let backupsRoutes = null;
let oauthRoutes = null;
let rateLimitAdminRoutes = null;
let rateLimitAdminService = null;
let timeWindowRoutes = null;
let sqlGuardMiddleware = null;
let federatedGraphQL = null;

webhookService = createWebhookService(logger);
configureWebhookService(webhookService);
webhookRoutes = createWebhookRoutes(webhookService, logger, adminAuth);

/**
 * Initialize the app with database services.
 * Must be called before starting the server.
 */
export async function initializeApp() {
  try {
    // Initialize Redis for distributed rate limiting
    const redisInitialized = await initializeRedisLimiter();
    if (redisInitialized) {
      logger.info('Redis rate limiter initialized');
    } else if (REDIS_URL) {
      logger.warn('Redis configured but not available, using memory-based rate limiting');
    }

    // Initialize endpoint-specific rate limiting
    const endpointLimiterInitialized = await initializeEndpointLimiter();
    if (endpointLimiterInitialized) {
      logger.info('Endpoint rate limiter initialized');
    }

    // Initialize IP access control
    const ipControlInitialized = await initializeIPAccessControl();
    if (ipControlInitialized) {
      logger.info('IP access control initialized');
    }

    // Create IP access control routes
    ipAccessRoutes = createIPAccessRoutes(logger, adminAuth);

    // Initialize database
    const db = await initDatabase(NODE_ENV);
    logger.info('Database initialized');

    // Initialize SQL injection guard (Issue #356). The middleware itself is
    // mounted at module load time so it runs before the routes and the 404.
    const sqlGuard = getSqlInjectionGuard();
    sqlGuardMiddleware = sqlInjectionGuardMiddleware(db, sqlGuard);

    // Mount SQL Injection Guard admin routes (uses initialized adminAuth)
    const sqlInjectionGuardRoutes = createSqlInjectionGuardRoutes(sqlGuard, adminAuth);
    app.use('/api/v1/sql-injection-guard', sqlInjectionGuardRoutes);
    app.use('/api/sql-injection-guard', sqlInjectionGuardRoutes);
    logger.info({ policy: getSqlInjectionBlockPolicy() }, 'SQL injection guard initialized');

    // Create API key service
    apiKeyService = createApiKeyService(db, logger);
    setMetricsApiKeyService(apiKeyService);

    // Create and bind adminAuth middleware
    adminAuth = createAdminAuth(apiKeyService);
    configureAdminAuth(adminAuth);
    logger.info('API key service initialized');

    webhookService = createWebhookService(logger, undefined, { db, persistWebhooks: true });
    configureWebhookService(webhookService);
    webhookRoutes = createWebhookRoutes(webhookService, logger, adminAuth);

    // Setup API keys router
    apiKeysRouter = createApiKeysRouter(apiKeyService, logger);

    // Create transaction service
    transactionService = createTransactionService(db, logger);
    setMetricsTransactionService(transactionService);
    logger.info('Transaction service initialized');

    // Setup analytics and purchases routes
    analyticsRoutes = createAnalyticsRoutes(transactionService, logger, adminAuth);
    purchasesRoutes = createPurchaseRoutes(transactionService, logger, adminAuth);
    priceHistoryHandler = createPriceHistoryHandler(transactionService, logger);

    // Setup rate limiting routes
    rateLimitingRoutes = createRateLimitingRoutes(logger, adminAuth);

    // Setup admin config routes
    adminConfigRoutes = createAdminConfigRoutes();

    // Setup backup management routes
    backupsRoutes = createBackupRoutes(backupService, logger);

    // Setup OAuth routes
    oauthRoutes = createOAuthRouter(db, logger);

    // Setup Rate Limit Admin routes
    rateLimitAdminService = new RateLimiterService();
    rateLimitAdminRoutes = createRateLimitAdminRoutes(rateLimitAdminService, adminAuth);

    // Setup Time Window routes
    const timeWindowService = new TimeWindowService(db, logger);
    timeWindowRoutes = createTimeWindowRoutes(timeWindowService, logger, adminAuth);

    // Initialize GraphQL Federation Gateway. The mount lives at module load
    // time (below) so it is registered before the 404 handler.
    federatedGraphQL = await createFederatedGraphQLServer({
      dataLayer: dataService,
      apiKeyService,
      transactionService,
      logger,
    });
    logger.info('GraphQL Federation gateway initialized at /graphql');

    return { db, apiKeyService, transactionService, federatedGraphQL };
  } catch (error) {
    reportError(error, { message: 'Failed to initialize app' });
    throw error;
  }
}

// Resolve the client IP once, before anything that keys on it.
app.use(createClientIpMiddleware());

// Error tracking must see every request before anything else can fail.
installErrorTrackingRequestScope(app);

// Comprehensive security headers middleware
app.use(createSecurityHeadersMiddleware(logger));

app.use(createCorsMiddleware());
// Request body size limit: 1MB for asset metadata (including descriptions, images, documents)
// This is documented and tested - see __tests__/requestBodySize.test.js
app.use(express.json({ limit: '1mb' }));

// Strict user-input sanitization (DOMPurify + encoding) applied to every
// incoming request body, query, and params BEFORE it reaches a handler and
// can be persisted to the database.
app.use(requireSanitization);

// Deferred SQL injection guard — installed by initializeApp() but registered
// here so it actually sees requests before the route handlers do.
app.use((req, res, next) => {
  if (!sqlGuardMiddleware) return next();
  return sqlGuardMiddleware(req, res, next);
});

app.use(partialResponseMiddleware());

// Request-ID middleware
// The ID is echoed in X-Request-ID and opened as an async context so every log
// line emitted while handling the request carries it (see logger.js).
app.use((req, res, next) => {
  const inboundRequestId = req.headers['x-request-id'];
  const id = isValidRequestId(inboundRequestId) ? inboundRequestId : newId('req');
  req.requestId = id;
  res.setHeader('X-Request-ID', id);
  runWithRequestContext({ requestId: id }, next);
});

// Issue #519: RFC 7807 problem-details interceptor — normalizes legacy error
// payloads from every handler into a consistent application/problem+json shape.
app.use(createProblemDetailsInterceptor());

app.use((req, res, next) => {
  if (Object.prototype.hasOwnProperty.call(req.query, 'api_key')) {
    return res.status(400).json({
      error: 'API keys must be sent in the x-api-key header; api_key in the query string is not supported.',
    });
  }
  return next();
});

// API request logging middleware
app.use(requestLogger);

// HTTP request logging (silent in test)
app.use(
  pinoHttp({
    logger,
    autoLogging: { ignore: (req) => ['/health', '/ready', '/livez', '/readyz'].includes(req.url) },
    genReqId: (req) => req.requestId,
    customProps: (req) => ({ requestId: req.requestId }),
  }),
);

// Extract wallet address for authentication detection
app.use(extractWalletMiddleware);

// Tiered rate limiting for all /api/* routes
// Different limits for anonymous, authenticated, and admin users
app.use('/api/', createTieredRateLimiter('read'));

// For write operations, apply stricter rate limiting
app.use('/api/', (req, res, next) => {
  if (['POST', 'PATCH', 'DELETE'].includes(req.method)) {
    return createTieredRateLimiter('write')(req, res, next);
  }
  next();
});

// IP Access Control (whitelist/blacklist)
app.use('/api/', createIPAccessControl());

// Endpoint-specific rate limiting (granular per-endpoint limits)
app.use('/api/', createEndpointRateLimiter());
app.use('/graphql', createEndpointRateLimiter());

// Prometheus metrics for backend observability (Issue #518)
app.use(metricsMiddleware);
app.get('/metrics', metricsAuthMiddleware, metricsHandler);

// Swagger docs — generated from JSDoc @openapi annotations + static spec (Issue #295)
const fullSwaggerSpec = swaggerJSDoc({
  definition: swaggerSpec,
  apis: [
    './src/routes/rwa.js',
    './src/routes/priceHistory.js',
    './src/routes/analytics.js',
    './src/routes/purchases.js',
    './src/routes/apiKeys.js',
    './src/routes/webhooks.js',
    './src/routes/flashLoanProtection.js',
  ],
});
app.use(
  '/api-docs',
  swaggerUi.serve,
  swaggerUi.setup(fullSwaggerSpec, {
    customSiteTitle: 'RWA Marketplace API Docs',
    customCss: '.swagger-ui .topbar { display: none }',
    swaggerOptions: {
      docExpansion: 'none',
      filter: true,
      displayRequestDuration: true,
      persistAuthorization: true,
    },
  }),
);
app.get('/api-docs.json', (_req, res) => res.json(fullSwaggerSpec));

// GraphQL schema documentation endpoint (Issue #295)
app.get('/graphql/docs', (_req, res) => {
  res.json({
    endpoint: '/graphql',
    playground:
      process.env.NODE_ENV !== 'production' || process.env.ENABLE_GRAPHQL_PLAYGROUND === 'true',
    stitchingInfo: '/graphql/stitching/info',
    schemaVersion: '2.0.0',
    message: 'See docs/api/graphql-schema.md for full type documentation',
  });
});

// Admin key verification (requires initialization)
app.get(
  '/api/admin/verify',
  (req, res, next) => adminAuth(req, res, next),
  (_req, res) => res.json({ ok: true }),
);

async function pingRedisDependency() {
  const redisUrl = process.env.REDIS_URL || null;
  if (!redisUrl) return { status: 'not_configured' };
  let pingClient = null;
  try {
    const Redis = (await import('ioredis')).default;
    pingClient = new Redis(redisUrl, {
      lazyConnect: true,
      connectTimeout: 2000,
      maxRetriesPerRequest: 0,
    });
    await pingClient.connect();
    await pingClient.ping();
    return { status: 'ok' };
  } catch {
    return { status: 'error', message: 'Redis configured but unreachable' };
  } finally {
    if (pingClient) pingClient.disconnect();
  }
}

async function getHealthResponse(requireDatabase = false) {
  const [storage, redis, databaseCheck] = await Promise.all([
    dataService.checkStorageHealth(),
    pingRedisDependency(),
    requireDatabase ? checkDatabaseHealth() : null,
  ]);
  const database = databaseCheck
    ? databaseCheck.healthy
      ? { status: 'ok', latencyMs: databaseCheck.latencyMs }
      : { status: 'error', message: databaseCheck.error || databaseCheck.status }
    : null;
  const ready = storage.status === 'ok'
    && redis.status !== 'error'
    && (!requireDatabase || database.status === 'ok');

  return {
    status: ready ? 'ok' : 'degraded',
    liveness: { status: 'alive' },
    readiness: { status: ready ? 'ready' : 'not_ready' },
    timestamp: new Date().toISOString(),
    service: { name: SERVICE_NAME, deploymentColor: DEPLOYMENT_COLOR, buildId: BUILD_ID },
    dependencies: {
      storage,
      ...(database ? { database } : {}),
      redis,
    },
  };
}

function healthHandler(requireDatabase = false) {
  return (_req, res) => getHealthResponse(requireDatabase).then((health) => {
    const statusCode = health.readiness.status === 'ready' ? 200 : 503;
    res.status(statusCode).json(health);
  });
}

// Liveness must stay cheap and dependency-free: if it failed on a storage or
// Redis blip, Kubernetes would restart healthy pods instead of just pulling
// them from the Service (that is /readyz's job).
function livenessHandler(_req, res) {
  res.status(200).json({
    status: 'ok',
    liveness: { status: 'alive' },
    uptimeSeconds: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
    service: { name: SERVICE_NAME, deploymentColor: DEPLOYMENT_COLOR, buildId: BUILD_ID },
  });
}

// /health and /ready share one dependency-aware response contract and are kept
// for existing callers; Kubernetes probes use /livez and /readyz (#1313).
app.get('/health', healthHandler());
app.get('/livez', livenessHandler);
app.get('/ready', healthHandler(true));
app.get('/readyz', healthHandler(true));

// Mount versioned router and backward-compatible alias
app.use('/api/v1', v1);
app.use('/api', v1);

const dispatchWebhookRoute = (req, res, next) => {
  if (!webhookRoutes) {
    return res.status(503).json({
      error: 'Webhook service not initialized',
      code: 'SERVICE_UNAVAILABLE',
    });
  }
  return webhookRoutes(req, res, next);
};
app.use('/api/v1/webhooks', dispatchWebhookRoute);
app.use('/api/webhooks', dispatchWebhookRoute);

const dispatchPriceHistoryRoute = (req, res, next) => {
  if (!priceHistoryHandler) {
    return res.status(503).json({
      error: 'Price history service not initialized',
      code: 'SERVICE_UNAVAILABLE',
    });
  }
  return priceHistoryHandler(req, res, next);
};
app.get('/api/v1/rwa/:contractId/price-history', dispatchPriceHistoryRoute);
app.get('/api/rwa/:contractId/price-history', dispatchPriceHistoryRoute);

// Mount API key management routes (admin only, after initialization)
app.use('/api/v1/api-keys', (req, res, next) => {
  if (!apiKeysRouter) {
    return res.status(503).json({
      error: 'API key service not initialized',
      code: 'SERVICE_UNAVAILABLE',
    });
  }
  adminAuth(req, res, () => apiKeysRouter(req, res, next));
});

app.use('/api/api-keys', (req, res, next) => {
  if (!apiKeysRouter) {
    return res.status(503).json({
      error: 'API key service not initialized',
      code: 'SERVICE_UNAVAILABLE',
    });
  }
  adminAuth(req, res, () => apiKeysRouter(req, res, next));
});

// Mount analytics routes
app.use('/api/v1/analytics', (req, res, next) => {
  if (!analyticsRoutes) {
    return res.status(503).json({
      error: 'Analytics service not initialized',
      code: 'SERVICE_UNAVAILABLE',
    });
  }
  analyticsRoutes(req, res, next);
});

app.use('/api/analytics', (req, res, next) => {
  if (!analyticsRoutes) {
    return res.status(503).json({
      error: 'Analytics service not initialized',
      code: 'SERVICE_UNAVAILABLE',
    });
  }
  analyticsRoutes(req, res, next);
});

// Mount purchases routes (for recording blockchain transactions)
app.use('/api/v1/purchases', (req, res, next) => {
  if (!purchasesRoutes) {
    return res.status(503).json({
      error: 'Purchase service not initialized',
      code: 'SERVICE_UNAVAILABLE',
    });
  }
  purchasesRoutes(req, res, next);
});

app.use('/api/purchases', (req, res, next) => {
  if (!purchasesRoutes) {
    return res.status(503).json({
      error: 'Purchase service not initialized',
      code: 'SERVICE_UNAVAILABLE',
    });
  }
  purchasesRoutes(req, res, next);
});

// Mount rate limiting management routes (admin only)
app.use('/api/v1/rate-limiting', (req, res, next) => {
  if (!rateLimitingRoutes) {
    return res.status(503).json({
      error: 'Rate limiting service not initialized',
      code: 'SERVICE_UNAVAILABLE',
    });
  }
  rateLimitingRoutes(req, res, next);
});

app.use('/api/rate-limiting', (req, res, next) => {
  if (!rateLimitingRoutes) {
    return res.status(503).json({
      error: 'Rate limiting service not initialized',
      code: 'SERVICE_UNAVAILABLE',
    });
  }
  rateLimitingRoutes(req, res, next);
});

// Mount Webhook management routes
app.use('/api/v1/webhooks', (req, res, next) => {
  if (!webhookRoutes) {
    return res
      .status(503)
      .json({ error: 'Webhook service not initialized', code: 'SERVICE_UNAVAILABLE' });
  }
  webhookRoutes(req, res, next);
});

app.use('/api/webhooks', (req, res, next) => {
  if (!webhookRoutes) {
    return res
      .status(503)
      .json({ error: 'Webhook service not initialized', code: 'SERVICE_UNAVAILABLE' });
  }
  webhookRoutes(req, res, next);
});

// Mount Flash Loan Protection routes
app.use('/api/v1/flash-loan-protection', (req, res, next) => {
  if (!flashLoanProtectionRoutes) {
    return res.status(503).json({
      error: 'Flash loan protection service not initialized',
      code: 'SERVICE_UNAVAILABLE',
    });
  }
  flashLoanProtectionRoutes(req, res, next);
});

app.use('/api/flash-loan-protection', (req, res, next) => {
  if (!flashLoanProtectionRoutes) {
    return res.status(503).json({
      error: 'Flash loan protection service not initialized',
      code: 'SERVICE_UNAVAILABLE',
    });
  }
  flashLoanProtectionRoutes(req, res, next);
});

// Mount API Monitoring routes
const apiMonitoringRoutes = createApiMonitoringRoutes();
app.use('/api/v1/api-monitor', apiMonitoringRoutes);
app.use('/api/api-monitor', apiMonitoringRoutes);

// Mount Statement routes (Issue #910)
const statementsRoutes = createStatementRoutes();
app.use('/api/v1/statements', statementsRoutes);
app.use('/api/statements', statementsRoutes);

// SQL Injection Guard routes are mounted inside initializeApp() below
// so they use the fully initialized adminAuth middleware

// Mount IP Access Control routes (admin only)
app.use('/api/v1/ip-access', (req, res, next) => {
  if (!ipAccessRoutes) {
    return res
      .status(503)
      .json({ error: 'IP access control service not initialized', code: 'SERVICE_UNAVAILABLE' });
  }
  adminAuth(req, res, () => ipAccessRoutes(req, res, next));
});

app.use('/api/ip-access', (req, res, next) => {
  if (!ipAccessRoutes) {
    return res
      .status(503)
      .json({ error: 'IP access control service not initialized', code: 'SERVICE_UNAVAILABLE' });
  }
  adminAuth(req, res, () => ipAccessRoutes(req, res, next));
});

// Mount Admin Configuration routes (admin only)
app.use('/api/v1/admin', (req, res, next) => {
  if (!adminConfigRoutes) {
    return res.status(503).json({ error: 'Admin config service not initialized', code: 'SERVICE_UNAVAILABLE' });
  }
  adminConfigRoutes(req, res, next);
});
app.use('/api/admin', (req, res, next) => {
  if (!adminConfigRoutes) {
    return res.status(503).json({ error: 'Admin config service not initialized', code: 'SERVICE_UNAVAILABLE' });
  }
  adminConfigRoutes(req, res, next);
});

// Mount Backup routes (admin only)
app.use('/api/v1/backups', (req, res, next) => {
  if (!backupsRoutes) {
    return res.status(503).json({ error: 'Backup service not initialized', code: 'SERVICE_UNAVAILABLE' });
  }
  adminAuth(req, res, () => backupsRoutes(req, res, next));
});
app.use('/api/backups', (req, res, next) => {
  if (!backupsRoutes) {
    return res.status(503).json({ error: 'Backup service not initialized', code: 'SERVICE_UNAVAILABLE' });
  }
  adminAuth(req, res, () => backupsRoutes(req, res, next));
});

// Mount OAuth routes
app.use('/api/v1/auth', (req, res, next) => {
  if (!oauthRoutes) {
    return res.status(503).json({ error: 'OAuth service not initialized', code: 'SERVICE_UNAVAILABLE' });
  }
  oauthRoutes(req, res, next);
});
app.use('/api/auth', (req, res, next) => {
  if (!oauthRoutes) {
    return res.status(503).json({ error: 'OAuth service not initialized', code: 'SERVICE_UNAVAILABLE' });
  }
  oauthRoutes(req, res, next);
});

// Mount Rate Limit Admin routes (admin only)
app.use('/api/v1/rate-limit-admin', (req, res, next) => {
  if (!rateLimitAdminRoutes) {
    return res.status(503).json({ error: 'Rate limit admin service not initialized', code: 'SERVICE_UNAVAILABLE' });
  }
  adminAuth(req, res, () => rateLimitAdminRoutes(req, res, next));
});
app.use('/api/rate-limit-admin', (req, res, next) => {
  if (!rateLimitAdminRoutes) {
    return res.status(503).json({ error: 'Rate limit admin service not initialized', code: 'SERVICE_UNAVAILABLE' });
  }
  adminAuth(req, res, () => rateLimitAdminRoutes(req, res, next));
});

// Mount Time Window routes
app.use('/api/v1/time-windows', (req, res, next) => {
  if (!timeWindowRoutes) {
    return res.status(503).json({ error: 'Time window service not initialized', code: 'SERVICE_UNAVAILABLE' });
  }
  timeWindowRoutes(req, res, next);
});
app.use('/api/time-windows', (req, res, next) => {
  if (!timeWindowRoutes) {
    return res.status(503).json({ error: 'Time window service not initialized', code: 'SERVICE_UNAVAILABLE' });
  }
  timeWindowRoutes(req, res, next);
});


// Tiered GraphQL rate limiting (anonymous / authenticated / admin)
app.use('/graphql', createGraphQLRateLimiter());

// Mount GraphQL Security Middleware
app.use('/graphql', createGraphQLPlaygroundSecurityMiddleware());

// Deferred federated GraphQL mount (registered before the 404 handler).
app.use('/graphql', (req, res, next) => {
  if (!federatedGraphQL) {
    return res.status(503).json({ error: 'GraphQL service not initialized', code: 'SERVICE_UNAVAILABLE' });
  }
  return federatedGraphQL.middleware(req, res, next);
});

// ── GraphQL Schema Stitching endpoints (Issue #294) ──────────────────────────
// Expose stitching metrics, health, and schema info
app.get('/graphql/stitching/health', (_req, res) => {
  const metrics = stitchingMetrics.getMetrics();
  res.json({
    status: 'ok',
    schemaVersion: getSchemaVersion(),
    services: stitchingConfig.subschemas.map((s) => ({
      name: s.name,
      endpoint: s.endpoint,
      enabled: s.enabled,
    })),
    metrics: {
      totalQueries: metrics.totalQueries,
      errorRate: metrics.errorRate,
    },
  });
});

app.get('/graphql/stitching/metrics', (_req, res) => {
  res.setHeader('Content-Type', 'text/plain');
  res.send(stitchingMetrics.toPrometheus());
});

app.get('/graphql/stitching/info', (_req, res) => {
  res.json({
    version: getSchemaVersion(),
    subschemas: stitchingConfig.subschemas.map((s) => ({
      name: s.name,
      endpoint: s.endpoint,
      enabled: s.enabled,
      mergeTypes: s.mergeTypes || [],
    })),
    conflictResolution: Object.keys(stitchingConfig.conflictResolution),
  });
});

// 404 handler (RFC 7807)
app.use(problemDetailsNotFoundHandler());

// Error tracking: report server-side failures to Sentry, tagged with the
// request ID so an alert can be traced back to the structured logs. Registered
// before problemDetailsErrorHandler(), which owns the log line for the same
// error. 4xx responses are client errors rather than incidents.
app.use((err, req, _res, next) => {
  const status = Number(err?.status) || Number(err?.statusCode) || 500;
  if (status >= 500) {
    captureException(err, {
      requestId: req.requestId,
      method: req.method,
      path: req.originalUrl || req.url,
    });
  }
  next(err);
});

// Issue #519: global RFC 7807 error exception filter/interceptor.
app.use(problemDetailsErrorHandler());

/**
 * Cleanup function to close resources
 */
export async function closeApp() {
  if (rateLimitAdminService) {
    rateLimitAdminService.destroy();
    rateLimitAdminService = null;
    rateLimitAdminRoutes = null;
  }
  await closeRedisLimiter();
  await closeEndpointLimiter();
  await closeIPAccessControl();
}
