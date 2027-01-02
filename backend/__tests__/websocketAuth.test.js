import assert from 'node:assert/strict';
import { isWsOriginAllowed, extractWsAuthContext, WebSocketManager } from '../websocket.js';

const env = { NODE_ENV: 'production', ALLOWED_ORIGINS: 'https://app.example.com,http://localhost:5173' };
assert.equal(isWsOriginAllowed('https://evil.example.com', env), false);
assert.equal(isWsOriginAllowed(undefined, env), false);
assert.equal(isWsOriginAllowed('https://app.example.com', env), true);

const unauth = extractWsAuthContext({ url: '/ws?tenantId=tenant-a', headers: {} });
assert.equal(unauth.authenticated, false);
assert.equal(unauth.tenantId, 'tenant-a');

const auth = extractWsAuthContext({
  url: '/ws',
  headers: { authorization: 'Bearer tok-123', 'x-tenant-id': 'tenant-b' },
});
assert.equal(auth.authenticated, true);
assert.equal(auth.tenantId, 'tenant-b');

const manager = new WebSocketManager();
const sent = [];
const fakeWs = {
  readyState: 1,
  send(raw) { sent.push(JSON.parse(raw)); },
  on() {},
};
const clientId = manager.registerConnection(fakeWs, { url: '/ws?tenantId=t1', headers: {} });
manager.subscribe(clientId, 'share-purchases');
assert.equal(sent.at(-1)?.code, 'UNAUTHORIZED');

console.log('PASS: websocketAuth.test.js');
