import assert from 'node:assert/strict';
import { validateAndAuthorizeWsTopic, WebSocketManager, WS_EVENT_TYPES } from '../websocket.js';

assert.equal(validateAndAuthorizeWsTopic(null, { authenticated: true }).code, 'INVALID_TOPIC');
assert.equal(validateAndAuthorizeWsTopic(123, { authenticated: true }).code, 'INVALID_TOPIC');
assert.equal(validateAndAuthorizeWsTopic('', { authenticated: true }).code, 'INVALID_TOPIC');
assert.equal(validateAndAuthorizeWsTopic('a'.repeat(129), { authenticated: true }).code, 'INVALID_TOPIC');
assert.equal(validateAndAuthorizeWsTopic('../admin', { authenticated: true }).code, 'INVALID_TOPIC');

assert.equal(validateAndAuthorizeWsTopic('admin:audit', { authenticated: true, roles: ['user'] }).code, 'FORBIDDEN_TOPIC');
assert.equal(validateAndAuthorizeWsTopic('admin:audit', { authenticated: true, isAdmin: true }).ok, true);
assert.equal(validateAndAuthorizeWsTopic('user:u1', { authenticated: true, userId: 'u2' }).code, 'FORBIDDEN_TOPIC');
assert.equal(validateAndAuthorizeWsTopic('user:u1', { authenticated: true, userId: 'u1' }).ok, true);

const manager = new WebSocketManager();
const sent = [];
const ws = { readyState: 1, send(raw) { sent.push(JSON.parse(raw)); }, on() {} };
const clientId = manager.registerConnection(ws, { url: '/ws', headers: {} });
manager.subscribe(clientId, { bad: 'topic' });
assert.equal(sent.at(-1)?.type, WS_EVENT_TYPES.ERROR);
assert.equal(sent.at(-1)?.code, 'INVALID_TOPIC');

console.log('PASS: websocketTopicAuth.test.js');
