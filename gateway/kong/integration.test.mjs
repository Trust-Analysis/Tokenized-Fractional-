import assert from 'node:assert/strict';
import test from 'node:test';

const enabled = process.env.KONG_INTEGRATION === '1';
const proxyUrls = (process.env.KONG_PROXY_URLS || process.env.KONG_PROXY_URL || 'http://localhost:8000')
  .split(',')
  .map((url) => url.trim())
  .filter(Boolean);
const backendUrl = process.env.BACKEND_URL || 'http://localhost:3001';
const loginPath = process.env.BACKEND_LOGIN_PATH || '/api/v1/auth/login';
const allowedOrigin = process.env.CORS_ALLOWED_ORIGIN || 'http://localhost:5173';
const deniedOrigin = 'https://not-allowed.example';
const rateLimitPath = process.env.KONG_RATE_LIMIT_PATH || '/api/rwa';

async function backendToken() {
  const response = await fetch(`${backendUrl}${loginPath}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: 'kong-integration@example.com',
      password: 'integration-password',
    }),
  });
  const body = await response.json();
  assert.ok(body.accessToken, `backend did not issue a token: ${JSON.stringify(body)}`);
  return body.accessToken;
}

function claims(token) {
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
}

function remaining(response) {
  const header =
    response.headers.get('x-ratelimit-remaining-minute') ||
    response.headers.get('x-ratelimit-remaining');
  return header === null ? null : Number(header);
}

test('a backend-issued token is accepted by Kong', { skip: !enabled }, async () => {
  const token = await backendToken();
  const payload = claims(token);
  assert.equal(payload.iss, process.env.JWT_ISSUER || 'rwa-marketplace');
  assert.equal(payload.aud, process.env.JWT_AUDIENCE || 'rwa-users');

  const unauthenticated = await fetch(`${proxyUrls[0]}/api/rwa`, { method: 'POST' });
  assert.equal(unauthenticated.status, 401);

  const authenticated = await fetch(`${proxyUrls[0]}/api/rwa`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ name: 'kong-jwt-integration', contractId: '0x0' }),
  });
  assert.notEqual(authenticated.status, 401);
  assert.notEqual(authenticated.status, 403);
});

test('Kong answers preflight only for allowed origins', { skip: !enabled }, async () => {
  const preflight = (origin) =>
    fetch(`${proxyUrls[0]}/api/rwa`, {
      method: 'OPTIONS',
      headers: {
        origin,
        'access-control-request-method': 'GET',
      },
    });

  const denied = await preflight(deniedOrigin);
  assert.notEqual(denied.headers.get('access-control-allow-origin'), deniedOrigin);
  assert.notEqual(denied.headers.get('access-control-allow-origin'), '*');

  const allowed = await preflight(allowedOrigin);
  assert.equal(allowed.headers.get('access-control-allow-origin'), allowedOrigin);
});

test(
  'rate-limit counters are shared across two Kong nodes',
  { skip: !enabled || proxyUrls.length < 2 },
  async (t) => {
    const observed = [];
    for (let i = 0; i < 6; i += 1) {
      const response = await fetch(`${proxyUrls[i % proxyUrls.length]}${rateLimitPath}`);
      const value = remaining(response);
      if (value === null || !Number.isFinite(value)) {
        t.skip('Kong did not expose rate-limit headers');
        return;
      }
      observed.push(value);
    }

    assert.equal(new Set(observed).size, observed.length);
    for (let i = 1; i < observed.length; i += 1) {
      assert.ok(observed[i] < observed[i - 1], `counter did not decrease: ${observed.join(', ')}`);
    }
  },
);
