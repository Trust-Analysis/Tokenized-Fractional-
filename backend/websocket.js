/**
 * WebSocket Server and Event Manager
 * Handles real-time updates for marketplace events (share purchases, price changes, etc.)
 * Enhanced with Dead Letter Queue for message reliability and delivery guarantees.
 */

import { WebSocketServer } from 'ws';
import { logger } from './src/services/logger.js';
import { websocketDLQService } from './src/services/websocketDLQService.js';
import { WebSocketRedisAdapter } from './websocketRedisAdapter.js';
import {
  WsConnectionRateLimiter,
  getWsRateLimitConfig,
  RATE_LIMIT_VERDICT,
  WS_RATE_LIMIT_CLOSE_CODE,
  WS_RATE_LIMIT_CLOSE_REASON,
} from './src/services/wsRateLimiter.js';

/**
 * Close codes the server uses when it ends a connection itself.
 * 1008 = Policy Violation, 1001 = Going Away (RFC 6455).
 */
export const WS_CLOSE_CODES = {
  RATE_LIMITED: WS_RATE_LIMIT_CLOSE_CODE,
  SERVER_SHUTDOWN: 1001,
};

/** Default heartbeat period (issue #1249). A socket that misses one full
 *  period without answering a protocol-level ping is terminated. */
export const DEFAULT_WS_HEARTBEAT_INTERVAL_MS = 30_000;

/** Minimum gap between rate-limit warnings sent to one client, so a flood
 *  is not answered with an equal flood of warnings. */
const RATE_LIMIT_WARNING_INTERVAL_MS = 1_000;

function readHeartbeatInterval(env = process.env) {
  const n = Number(env.WS_HEARTBEAT_INTERVAL_MS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_WS_HEARTBEAT_INTERVAL_MS;
}

/**
 * Event types for WebSocket communication
 */
export const WS_EVENT_TYPES = {
  SHARE_PURCHASED: 'share_purchased',
  PRICE_UPDATED: 'price_updated',
  ASSET_LISTED: 'asset_listed',
  ASSET_UPDATED: 'asset_updated',
  AVAILABILITY_CHANGED: 'availability_changed',
  MARKETPLACE_PAUSED: 'marketplace_paused',
  MARKETPLACE_UNPAUSED: 'marketplace_unpaused',
  CONNECTION_ESTABLISHED: 'connection_established',
  SUBSCRIPTION_CONFIRMED: 'subscription_confirmed',
  RATE_LIMITED: 'rate_limited',
  ERROR: 'error',
};

/**
 * WebSocket Manager - Manages connections and broadcasts events
 * Enhanced with DLQ for message reliability and sequence tracking
 */
const PUBLIC_WS_TOPICS = new Set(["marketplace-status", "assets", "market:public"]);

function getAllowedWsOrigins(env = process.env) {
  const raw = env.ALLOWED_ORIGINS || env.CORS_ORIGIN || "";
  return raw.split(",").map((v) => v.trim()).filter(Boolean);
}

export function isWsOriginAllowed(origin, env = process.env) {
  const allowlist = getAllowedWsOrigins(env);
  if (allowlist.length === 0) return env.NODE_ENV !== "production";
  if (!origin) return false;
  return allowlist.includes(origin);
}

export function extractWsAuthContext(req) {
  if (!req) return { token: null, tenantId: null, authenticated: false };
  const authHeader = req.headers?.authorization || "";
  const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const url = new URL(req.url || "/ws", "http://localhost");
  const token = bearer || url.searchParams.get("token") || url.searchParams.get("ticket") || "";
  const tenantId = req.headers?.["x-tenant-id"] || url.searchParams.get("tenantId") || null;
  return { token: token || null, tenantId, authenticated: Boolean(token) };
}
const WS_TOPIC_MAX_LENGTH = 128;
const WS_TOPIC_PATTERN = /^(?:[a-z0-9_-]+|asset:[A-Za-z0-9_-]+|(?:user|account|portfolio|tenant):[A-Za-z0-9_-]+|(?:admin|system):[a-z0-9_-]+)$/;

export function validateAndAuthorizeWsTopic(topic, client = {}) {
  if (typeof topic !== "string") {
    return { ok: false, code: "INVALID_TOPIC", message: "Topic must be a string" };
  }
  const normalized = topic.trim();
  if (normalized.length === 0 || normalized.length > WS_TOPIC_MAX_LENGTH) {
    return { ok: false, code: "INVALID_TOPIC", message: "Topic length is invalid" };
  }
  if (!WS_TOPIC_PATTERN.test(normalized)) {
    return { ok: false, code: "INVALID_TOPIC", message: "Topic format is not allowed" };
  }

  const isAdmin = Boolean(client.isAdmin) || (Array.isArray(client.roles) && client.roles.includes("admin"));

  if (normalized.startsWith("admin:") || normalized.startsWith("system:")) {
    if (!isAdmin) {
      return { ok: false, code: "FORBIDDEN_TOPIC", message: "Admin privileges required for topic" };
    }
    return { ok: true, topic: normalized };
  }

  const scopedMatch = normalized.match(/^(user|account|portfolio):(.+)$/);
  if (scopedMatch) {
    const subjectId = scopedMatch[2];
    if (!client.authenticated || (!isAdmin && client.userId !== subjectId)) {
      return { ok: false, code: "FORBIDDEN_TOPIC", message: "Not authorized for scoped topic" };
    }
    return { ok: true, topic: normalized };
  }

  if (!PUBLIC_WS_TOPICS.has(normalized) && !client.authenticated) {
    return { ok: false, code: "UNAUTHORIZED", message: "Authentication required for topic" };
  }

  return { ok: true, topic: normalized };
}
export const DEFAULT_WS_MAX_PAYLOAD_BYTES = 16 * 1024;
export const DEFAULT_WS_MAX_SUBSCRIPTIONS_PER_CLIENT = 50;
export const DEFAULT_WS_MAX_CONNECTIONS_PER_IP = 10;
export const WS_RESOURCE_CLOSE_CODES = {
  MAX_CONNECTIONS_PER_IP: 1008,
  SUBSCRIPTION_LIMIT: 1008,
};

export function getWsResourceLimits(env = process.env) {
  const maxPayload = Number(env.WS_MAX_PAYLOAD_BYTES);
  const maxSubscriptionsPerClient = Number(env.WS_MAX_SUBSCRIPTIONS_PER_CLIENT);
  const maxConnectionsPerIp = Number(env.WS_MAX_CONNECTIONS_PER_IP);
  return {
    maxPayload: Number.isFinite(maxPayload) && maxPayload > 0 ? maxPayload : DEFAULT_WS_MAX_PAYLOAD_BYTES,
    maxSubscriptionsPerClient:
      Number.isFinite(maxSubscriptionsPerClient) && maxSubscriptionsPerClient > 0
        ? maxSubscriptionsPerClient
        : DEFAULT_WS_MAX_SUBSCRIPTIONS_PER_CLIENT,
    maxConnectionsPerIp:
      Number.isFinite(maxConnectionsPerIp) && maxConnectionsPerIp > 0
        ? maxConnectionsPerIp
        : DEFAULT_WS_MAX_CONNECTIONS_PER_IP,
  };
}

export function extractClientIp(req) {
  if (!req) return "unknown";
  const forwarded = req.headers?.["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0].trim();
  }
  return req.socket?.remoteAddress || req.connection?.remoteAddress || "unknown";
}
export class WebSocketManager {
  /**
   * @param {Object} [options]
   * @param {Object} [options.rateLimit] - Overrides for the per-connection
   *   token bucket (see getWsRateLimitConfig). Issue #1250.
   * @param {number} [options.heartbeatIntervalMs] - Protocol ping period.
   *   Issue #1249.
   * @param {() => number} [options.now] - Clock, injectable for tests.
   */
  constructor(options = {}) {
    this.wss = null;
    // Map of clientId -> { ws, subscriptions, lastSeqId, rateLimiter, isAlive }
    this.clients = new Map();
    this.subscriptions = new Map(); // Map of topic -> Set of clientIds
    this.clientLastSeqId = new Map(); // Map of clientId -> Map<channel, lastSeqId>
    this.redisAdapter = null; // Optional Redis Pub/Sub adapter (Issue #593)

    this.now = options.now || Date.now;
    this.rateLimitConfig = { ...getWsRateLimitConfig(), ...(options.rateLimit || {}) };
    this.heartbeatIntervalMs = options.heartbeatIntervalMs || readHeartbeatInterval();
    this.resourceLimits = { ...getWsResourceLimits(), ...(options.resourceLimits || {}) };
    this.ipConnectionCounts = new Map();
    this.heartbeatTimer = null;

    // Cumulative counters, read by metricsService on scrape.
    this.counters = {
      rateLimitedFrames: 0,
      rateLimitDisconnects: 0,
      heartbeatTerminations: 0,
    };
  }

  /**
   * Initialize WebSocket server attached to HTTP server
   */
  initialize(server) {
    this.wss = new WebSocketServer({
      server,
      path: '/ws',
      maxPayload: this.resourceLimits.maxPayload,
      verifyClient: (info, done) => {
        const origin = info.req?.headers?.origin;
        if (!isWsOriginAllowed(origin)) {
          return done(false, 403, "Forbidden: origin not allowed");
        }
        const ip = extractClientIp(info.req);
        const activeForIp = this.ipConnectionCounts.get(ip) || 0;
        if (activeForIp >= this.resourceLimits.maxConnectionsPerIp) {
          return done(false, 429, "Too Many Connections: per-IP limit exceeded");
        }
        return done(true);
      },
    });

    this.wss.on('connection', (ws, req) => {
      this.registerConnection(ws, req);
    });

    this.wss.on('close', () => {
      this.stopHeartbeat();
    });

    this.startHeartbeat();

    logger.info(
      { heartbeatIntervalMs: this.heartbeatIntervalMs, rateLimit: this.rateLimitConfig },
      'WebSocket server initialized at /ws',
    );
    return this.wss;
  }

  /**
   * Register a newly accepted socket: client record, rate limiter, heartbeat
   * state and event handlers. Split out of initialize() so tests can drive it
   * directly. Returns the generated clientId.
   */
  registerConnection(ws, req = null) {
    const clientId = this.generateClientId();
    const auth = extractWsAuthContext(req);
    const clientIp = extractClientIp(req);
    this.ipConnectionCounts.set(clientIp, (this.ipConnectionCounts.get(clientIp) || 0) + 1);
    logger.info({ clientId, clientIp, tenantId: auth.tenantId, authenticated: auth.authenticated }, 'WebSocket client connected');

    const client = {
      ws,
      subscriptions: new Set(),
      clientId,
      lastSeqId: new Map(), // Track last sequence ID per channel
      rateLimiter: new WsConnectionRateLimiter(this.rateLimitConfig, this.now),
      lastRateLimitWarningAt: Number.NEGATIVE_INFINITY,
      isAlive: true, // set false on each heartbeat tick, back to true on pong
      tenantId: auth.tenantId,
      authenticated: auth.authenticated,
      clientIp,
    };

    this.clients.set(clientId, client);
    this.clientLastSeqId.set(clientId, new Map());

    // Send connection confirmation
    this.send(ws, {
      type: WS_EVENT_TYPES.CONNECTION_ESTABLISHED,
      clientId,
      timestamp: new Date().toISOString(),
    });

    ws.on('pong', () => {
      const current = this.clients.get(clientId);
      if (current) current.isAlive = true;
    });

    ws.on('message', (data) => {
      this.handleMessage(clientId, data);
    });

    ws.on('close', () => {
      this.handleDisconnect(clientId);
    });

    ws.on('error', (error) => {
      logger.error({ clientId, error: error.message }, 'WebSocket error');
      this.send(ws, {
        type: WS_EVENT_TYPES.ERROR,
        message: 'WebSocket error occurred',
        timestamp: new Date().toISOString(),
      });
    });

    return clientId;
  }

  /**
   * Start the protocol-level heartbeat (issue #1249). On every tick, any
   * client that has not answered the previous ping with a pong is terminated
   * and removed from every client/topic set; the rest are marked not-alive
   * and pinged again. Idempotent.
   */
  startHeartbeat(intervalMs = this.heartbeatIntervalMs) {
    if (this.heartbeatTimer) return;
    this.heartbeatIntervalMs = intervalMs;
    this.heartbeatTimer = setInterval(() => this.runHeartbeat(), intervalMs);
    // Never keep the process alive just for the heartbeat.
    if (typeof this.heartbeatTimer.unref === 'function') this.heartbeatTimer.unref();
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  /**
   * Terminate a socket that failed the heartbeat and drop it from all registries.
   */
  reapStaleClient(clientId, client, reason) {
    logger.warn({ clientId, reason }, 'Terminating unresponsive WebSocket client');
    try {
      client.ws.terminate();
    } catch (error) {
      logger.error({ clientId, error: error.message }, 'Failed to terminate stale WebSocket');
    }
    this.handleDisconnect(clientId);
    this.counters.heartbeatTerminations += 1;
  }

  /**
   * One heartbeat sweep. Returns the clientIds that were terminated.
   */
  runHeartbeat() {
    const terminated = [];

    // Snapshot first: reaping mutates this.clients.
    for (const [clientId, client] of Array.from(this.clients.entries())) {
      if (!client.isAlive) {
        this.reapStaleClient(clientId, client, 'missed_heartbeat');
        terminated.push(clientId);
        continue;
      }

      client.isAlive = false;
      try {
        client.ws.ping();
      } catch (error) {
        // A socket that cannot even be pinged is gone; reap it now.
        this.reapStaleClient(clientId, client, `ping_failed: ${error.message}`);
        terminated.push(clientId);
      }
    }

    return terminated;
  }

  /**
   * Apply the per-connection token bucket to one incoming frame (issue #1250).
   * Returns true when the frame may be processed.
   */
  enforceRateLimit(clientId, client) {
    const verdict = client.rateLimiter ? client.rateLimiter.consume(1) : RATE_LIMIT_VERDICT.ALLOW;

    if (verdict === RATE_LIMIT_VERDICT.ALLOW) return true;

    this.counters.rateLimitedFrames += 1;

    if (verdict === RATE_LIMIT_VERDICT.DISCONNECT) {
      this.disconnectForRateLimit(clientId, client);
      return false;
    }

    const violations = client.rateLimiter.recentViolations;
    const now = this.now();
    if (now - client.lastRateLimitWarningAt >= RATE_LIMIT_WARNING_INTERVAL_MS) {
      client.lastRateLimitWarningAt = now;
      this.send(client.ws, {
        type: WS_EVENT_TYPES.RATE_LIMITED,
        code: 'RATE_LIMITED',
        message: 'Too many messages; frame dropped',
        violations,
        maxViolations: this.rateLimitConfig.maxViolations,
        timestamp: new Date().toISOString(),
      });
    }
    logger.warn({ clientId, violations }, 'WebSocket frame rate-limited');
    return false;
  }

  /**
   * Close a repeat offender with an explicit code/reason and drop it from all
   * registries straight away, without waiting for the close handshake.
   */
  disconnectForRateLimit(clientId, client) {
    logger.warn(
      { clientId, violations: client.rateLimiter.recentViolations },
      'WebSocket client exceeded rate-limit violations; disconnecting',
    );
    this.send(client.ws, {
      type: WS_EVENT_TYPES.ERROR,
      code: 'RATE_LIMIT_DISCONNECT',
      message: 'Disconnected for repeatedly exceeding the message rate limit',
      timestamp: new Date().toISOString(),
    });
    try {
      client.ws.close(WS_CLOSE_CODES.RATE_LIMITED, WS_RATE_LIMIT_CLOSE_REASON);
    } catch (error) {
      logger.error({ clientId, error: error.message }, 'Failed to close rate-limited WebSocket');
      try {
        client.ws.terminate();
      } catch {
        // already closed
      }
    }
    this.counters.rateLimitDisconnects += 1;
    this.handleDisconnect(clientId);
  }

  /**
   * Handle incoming messages from clients
   */
  handleMessage(clientId, data) {
    const client = this.clients.get(clientId);

    if (!client) {
      logger.warn({ clientId }, 'Received message from unknown client');
      return;
    }

    // Any inbound traffic proves the peer is alive.
    client.isAlive = true;

    // Rate-limit before parsing so malformed floods are throttled too.
    if (!this.enforceRateLimit(clientId, client)) return;

    try {
      const message = JSON.parse(data);

      switch (message.action) {
        case 'subscribe':
          this.subscribe(clientId, message.topic);
          break;
        case 'unsubscribe':
          this.unsubscribe(clientId, message.topic);
          break;
        case 'ping':
          this.send(client.ws, { type: 'pong', timestamp: new Date().toISOString() });
          break;
        case 'request_missing_messages':
          this.handleMissingMessageRequest(clientId, message);
          break;
        default:
          logger.warn({ clientId, action: message.action }, 'Unknown action');
      }
    } catch (error) {
      logger.error({ clientId, error: error.message }, 'Failed to parse WebSocket message');
    }
  }

  /**
   * Handle client disconnection
   */
  handleDisconnect(clientId) {
    const client = this.clients.get(clientId);
    if (!client) return;

    // Remove from all subscriptions
    for (const [topic, subscribers] of this.subscriptions) {
      if (subscribers.has(clientId)) {
        subscribers.delete(clientId);
        if (subscribers.size === 0) {
          this.subscriptions.delete(topic);
        }
      }
    }

    client.subscriptions.clear();
    if (client.clientIp) {
      const nextCount = (this.ipConnectionCounts.get(client.clientIp) || 1) - 1;
      if (nextCount > 0) this.ipConnectionCounts.set(client.clientIp, nextCount);
      else this.ipConnectionCounts.delete(client.clientIp);
    }
    this.clients.delete(clientId);
    this.clientLastSeqId.delete(clientId);
    logger.info({ clientId }, 'WebSocket client disconnected');
  }

  /**
   * Subscribe client to a topic
   */
  subscribe(clientId, topic) {
    const client = this.clients.get(clientId);
    if (!client) return;

    const check = validateAndAuthorizeWsTopic(topic, client);
    if (!check.ok) {
      this.send(client.ws, {
        type: WS_EVENT_TYPES.ERROR,
        code: check.code,
        message: check.message,
        topic: typeof topic === "string" ? topic : null,
        timestamp: new Date().toISOString(),
      });
      return;
    }

    const validTopic = check.topic;
    if (!client.subscriptions.has(validTopic) && client.subscriptions.size >= this.resourceLimits.maxSubscriptionsPerClient) {
      this.send(client.ws, {
        type: WS_EVENT_TYPES.ERROR,
        code: "SUBSCRIPTION_LIMIT_EXCEEDED",
        message: `Maximum subscriptions per client (${this.resourceLimits.maxSubscriptionsPerClient}) exceeded`,
        topic: validTopic,
        timestamp: new Date().toISOString(),
      });
      try {
        client.ws.close(WS_RESOURCE_CLOSE_CODES.SUBSCRIPTION_LIMIT, "Subscription limit exceeded");
      } catch {
        // ignore close errors on mock sockets
      }
      return;
    }
    client.subscriptions.add(validTopic);

    if (!this.subscriptions.has(validTopic)) {
      this.subscriptions.set(validTopic, new Set());
    }
    this.subscriptions.get(validTopic).add(clientId);

    this.send(client.ws, {
      type: WS_EVENT_TYPES.SUBSCRIPTION_CONFIRMED,
      topic: validTopic,
      timestamp: new Date().toISOString(),
    });

    logger.debug({ clientId, topic: validTopic }, "Client subscribed to topic");
  }
  /**
   * Unsubscribe client from a topic
   */
  unsubscribe(clientId, topic) {
    const client = this.clients.get(clientId);
    if (!client) return;

    client.subscriptions.delete(topic);

    const subscribers = this.subscriptions.get(topic);
    if (subscribers) {
      subscribers.delete(clientId);
      if (subscribers.size === 0) {
        this.subscriptions.delete(topic);
      }
    }

    logger.debug({ clientId, topic }, 'Client unsubscribed from topic');
  }

  /**
   * Handle missing message request from client
   */
  async handleMissingMessageRequest(clientId, message) {
    const { topic, fromSeqId, toSeqId } = message;
    const client = this.clients.get(clientId);
    
    if (!client) {
      logger.warn({ clientId }, 'Missing message request from unknown client');
      return;
    }

    try {
      const missingMessages = await websocketDLQService.getMessagesInRange(topic, fromSeqId, toSeqId);
      
      logger.info({ clientId, topic, fromSeqId, toSeqId, count: missingMessages.length }, 'Sending missing messages to client');
      
      for (const msg of missingMessages) {
        this.send(client.ws, {
          type: 'historical_message',
          topic: msg.channel,
          data: msg.message,
          seqId: msg.seqId,
          timestamp: msg.timestamp,
        });
      }

      // Update client's last sequence ID
      const clientSeqIds = this.clientLastSeqId.get(clientId);
      if (clientSeqIds && missingMessages.length > 0) {
        const lastMsg = missingMessages[missingMessages.length - 1];
        clientSeqIds.set(topic, lastMsg.seqId);
      }
    } catch (error) {
      logger.error({ clientId, topic, error: error.message }, 'Failed to retrieve missing messages');
      this.send(client.ws, {
        type: WS_EVENT_TYPES.ERROR,
        message: 'Failed to retrieve missing messages',
        timestamp: new Date().toISOString(),
      });
    }
  }

  /**
   * Broadcast event to all clients subscribed to a topic
   * Enhanced with sequence numbers and DLQ integration.
   *
   * Issue #593: when a Redis Pub/Sub adapter is attached, the message is also
   * fanned out to every other backend instance so clients connected to any
   * horizontal node receive it.
   */
  async broadcast(topic, event) {
    const subscribers = this.subscriptions.get(topic);

    // Assign sequence number for this broadcast (even with zero local
    // subscribers, so the Redis fan-out still carries a seqId)
    const seqId = websocketDLQService.getNextSequenceNumber(topic);

    const message = JSON.stringify({
      type: event.type,
      topic,
      data: event.data,
      seqId,
      timestamp: new Date().toISOString(),
    });

    // Fan the broadcast out to other instances through Redis Pub/Sub. This
    // must happen even when this instance has no local subscribers, because
    // another instance might.
    if (this.redisAdapter) {
      this.redisAdapter.publish(topic, message);
    }

    if (!subscribers || subscribers.size === 0) return;

    // Store message in DLQ
    await websocketDLQService.storeMessage(topic, { type: event.type, data: event.data }, seqId);

    const failedClients = [];

    for (const clientId of subscribers) {
      const client = this.clients.get(clientId);
      if (client && client.ws.readyState === 1) { // WebSocket.OPEN
        try {
          client.ws.send(message);
          
          // Update client's last sequence ID for this topic
          const clientSeqIds = this.clientLastSeqId.get(clientId);
          if (clientSeqIds) {
            clientSeqIds.set(topic, seqId);
          }
        } catch (error) {
          logger.error({ clientId, error: error.message }, 'Failed to send message');
          await websocketDLQService.logDeliveryFailure(topic, clientId, seqId, error);
          failedClients.push(clientId);
        }
      }
    }

    // Clean up failed clients
    failedClients.forEach(clientId => this.handleDisconnect(clientId));

    logger.debug(
      { topic, seqId, subscriberCount: subscribers.size, sentCount: subscribers.size - failedClients.length },
      'Event broadcasted with sequence number'
    );
  }

  /**
   * Deliver a broadcast that originated on another instance (received via the
   * Redis Pub/Sub adapter, Issue #593). The payload is the fully serialized
   * message produced by the origin instance, so we only forward it to local
   * subscribers — never re-publish it.
   */
  handleRemoteBroadcast(topic, message) {
    const subscribers = this.subscriptions.get(topic);
    if (!subscribers || subscribers.size === 0) return;

    let parsed = message;
    if (typeof parsed === 'string') {
      try {
        parsed = JSON.parse(parsed);
      } catch (error) {
        logger.error({ error: error.message, topic }, 'Failed to parse remote WebSocket message');
        return;
      }
    }

    const failedClients = [];

    for (const clientId of subscribers) {
      const client = this.clients.get(clientId);
      if (client && client.ws.readyState === 1) { // WebSocket.OPEN
        try {
          client.ws.send(JSON.stringify(parsed));

          // Track the origin instance's sequence number for this topic
          const clientSeqIds = this.clientLastSeqId.get(clientId);
          if (clientSeqIds && parsed.seqId != null) {
            clientSeqIds.set(topic, parsed.seqId);
          }
        } catch (error) {
          logger.error({ clientId, error: error.message }, 'Failed to send remote WebSocket message');
          failedClients.push(clientId);
        }
      }
    }

    failedClients.forEach(clientId => this.handleDisconnect(clientId));
  }

  /**
   * Attach the Redis Pub/Sub adapter for cross-instance broadcasting
   * (Issue #593). Safe to call when Redis is unavailable — the adapter
   * disables itself and the manager keeps working in single-node mode.
   *
   * @param {Object} [options] - Overrides for { redisUrl, channel, instanceId }
   * @returns {Promise<WebSocketRedisAdapter|null>}
   */
  async connectRedisAdapter(options = {}) {
    if (process.env.REDIS_DISABLE_PUBSUB === 'true') return null;
    this.redisAdapter = new WebSocketRedisAdapter(this, options);
    await this.redisAdapter.connect();
    return this.redisAdapter;
  }

  /**
   * Send message to specific client
   */
  send(ws, message) {
    try {
      if (ws.readyState === 1) { // WebSocket.OPEN
        ws.send(JSON.stringify(message));
      }
    } catch (error) {
      logger.error({ error: error.message }, 'Failed to send WebSocket message');
    }
  }

  /**
   * Broadcast share purchase event
   */
  broadcastSharePurchase(contractId, buyerAddress, sharesToBuy, totalCost) {
    this.broadcast('share-purchases', {
      type: WS_EVENT_TYPES.SHARE_PURCHASED,
      data: {
        contractId,
        buyerAddress,
        sharesToBuy,
        totalCost,
      },
    });

    // Also broadcast to asset-specific topic
    this.broadcast(`asset:${contractId}`, {
      type: WS_EVENT_TYPES.SHARE_PURCHASED,
      data: {
        contractId,
        buyerAddress,
        sharesToBuy,
        totalCost,
      },
    });
  }

  /**
   * Broadcast price update event
   */
  broadcastPriceUpdate(contractId, newPrice) {
    this.broadcast(`asset:${contractId}`, {
      type: WS_EVENT_TYPES.PRICE_UPDATED,
      data: {
        contractId,
        newPrice,
      },
    });
  }

  /**
   * Broadcast availability change event
   */
  broadcastAvailabilityChange(contractId, availableShares) {
    this.broadcast(`asset:${contractId}`, {
      type: WS_EVENT_TYPES.AVAILABILITY_CHANGED,
      data: {
        contractId,
        availableShares,
      },
    });
  }

  /**
   * Broadcast asset update event
   */
  broadcastAssetUpdate(contractId, assetData) {
    this.broadcast('assets', {
      type: WS_EVENT_TYPES.ASSET_UPDATED,
      data: {
        contractId,
        asset: assetData,
      },
    });

    this.broadcast(`asset:${contractId}`, {
      type: WS_EVENT_TYPES.ASSET_UPDATED,
      data: {
        contractId,
        asset: assetData,
      },
    });
  }

  /**
   * Broadcast marketplace pause/unpause
   */
  broadcastMarketplaceStatus(isPaused) {
    const eventType = isPaused ? WS_EVENT_TYPES.MARKETPLACE_PAUSED : WS_EVENT_TYPES.MARKETPLACE_UNPAUSED;
    this.broadcast('marketplace-status', {
      type: eventType,
      data: { isPaused },
    });
  }

  /**
   * Get connection stats
   */
  getStats() {
    return {
      connectedClients: this.getConnectedClientCount(),
      activeTopics: this.subscriptions.size,
      totalSubscriptions: Array.from(this.subscriptions.values()).reduce(
        (sum, set) => sum + set.size,
        0
      ),
      redisConnected: this.redisAdapter ? this.redisAdapter.connected : false,
      rateLimitedFrames: this.counters.rateLimitedFrames,
      rateLimitDisconnects: this.counters.rateLimitDisconnects,
      heartbeatTerminations: this.counters.heartbeatTerminations,
    };
  }

  /**
   * Live connected-client count (issue #1249). Accurate because both the
   * heartbeat and the rate-limit paths remove clients synchronously.
   */
  getConnectedClientCount() {
    return this.clients.size;
  }

  /**
   * Generate unique client ID
   */
  generateClientId() {
    return `client-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  }

  /**
   * Close WebSocket server
   */
  async close() {
    this.stopHeartbeat();
    if (this.redisAdapter) {
      await this.redisAdapter.close();
      this.redisAdapter = null;
    }
    if (this.wss) {
      this.wss.close();
      logger.info('WebSocket server closed');
    }
  }
}

// Export singleton instance
export const wsManager = new WebSocketManager();
