import assert from 'node:assert/strict';
import {
  DEFAULT_WS_MAX_PAYLOAD_BYTES,
  getWsResourceLimits,
  extractClientIp,
  WebSocketManager,
  WS_EVENT_TYPES,
} from '../websocket.js';

assert.equal(DEFAULT_WS_MAX_PAYLOAD_BYTES, 16 * 1024);

const custom = getWsResourceLimits({
  WS_MAX_PAYLOAD_BYTES: '8192',
  WS_MAX_SUBSCRIPTIONS_PER_CLIENT: '2',
  WS_MAX_CONNECTIONS_PER_IP: '1',
});
assert.equal(custom.maxPayload, 8192);
assert.equal(custom.maxSubscriptionsPerClient, 2);
assert.equal(custom.maxConnectionsPerIp, 1);

assert.equal(extractClientIp({ headers: { 'x-forwarded-for': '203.0.113.9, 10.0.0.1' } }), '203.0.113.9');

const manager = new WebSocketManager({
  resourceLimits: { maxSubscriptionsPerClient: 1, maxConnectionsPerIp: 2 },
});

const sent = [];
let closed = null;
const ws = {
  readyState: 1,
  send(raw) { sent.push(JSON.parse(raw)); },
  close(code, reason) { closed = { code, reason }; },
  on() {},
};

const req = { url: '/ws', headers: { authorization: 'Bearer tok', 'x-forwarded-for': '198.51.100.4' } };
const clientId = manager.registerConnection(ws, req);
assert.equal(manager.ipConnectionCounts.get('198.51.100.4'), 1);

manager.subscribe(clientId, 'assets');
manager.subscribe(clientId, 'marketplace-status');
assert.equal(sent.at(-1)?.type, WS_EVENT_TYPES.ERROR);
assert.equal(sent.at(-1)?.code, 'SUBSCRIPTION_LIMIT_EXCEEDED');
assert.equal(closed?.code, 1008);

manager.handleDisconnect(clientId);
assert.equal(manager.ipConnectionCounts.has('198.51.100.4'), false);

console.log('PASS: websocketResourceLimits.test.js');
