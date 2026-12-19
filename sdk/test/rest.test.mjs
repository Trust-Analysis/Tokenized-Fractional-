/**
 * SDK REST error-context tests (Issue #1212).
 *
 * Runs against the compiled output in dist/ (`npm test` builds first) using
 * Node's built-in test runner — no extra test dependencies.
 */

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { ApiError, RwaApiClient } from '../dist/rest.js';

function clientReturning(response) {
  return new RwaApiClient({
    baseUrl: 'https://api.example.test',
    fetch: async () => response,
  });
}

async function captureError(promise) {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof ApiError);
    return error;
  }
  assert.fail('Expected request to reject');
}

test('ApiError keeps a raw HTML error body and exposes headers, requestId and retryAfter (#1212)', async () => {
  const html = '<html><body><h1>502 Bad Gateway</h1></body></html>';
  const response = new Response(html, {
    status: 502,
    headers: {
      'content-type': 'text/html',
      'x-request-id': 'req-html-502',
      'retry-after': '30',
    },
  });

  const error = await captureError(clientReturning(response).listAssets());

  assert.equal(error.status, 502);
  assert.equal(error.body, html);
  assert.equal(error.message, 'API request failed with status 502');
  assert.equal(error.requestId, 'req-html-502');
  assert.equal(error.retryAfter, 30);
  assert.equal(error.headers.get('content-type'), 'text/html');
  assert.equal(error.headers.get('x-request-id'), 'req-html-502');
});

test('ApiError uses null for an empty error body and leaves optional fields undefined (#1212)', async () => {
  const response = new Response('', { status: 503 });

  const error = await captureError(clientReturning(response).searchAssets({ search: 'x' }));

  assert.equal(error.status, 503);
  assert.equal(error.body, null);
  assert.equal(error.message, 'API request failed with status 503');
  assert.equal(error.requestId, undefined);
  assert.equal(error.retryAfter, undefined);
  assert.equal(error.headers.get('retry-after'), null);
});

test('ApiError parses JSON error bodies and keeps the server message (#1212)', async () => {
  const payload = { error: 'Invalid asset query', details: { page: 'too large' } };
  const response = new Response(JSON.stringify(payload), {
    status: 400,
    headers: { 'content-type': 'application/json', 'X-Request-ID': 'req-json-400' },
  });

  const error = await captureError(clientReturning(response).listAssets());

  assert.equal(error.status, 400);
  assert.deepEqual(error.body, payload);
  assert.equal(error.message, 'Invalid asset query');
  assert.equal(error.requestId, 'req-json-400');
  assert.equal(error.retryAfter, undefined);
});

test('ApiError converts an HTTP-date Retry-After header to seconds (#1212)', async () => {
  const future = new Date(Date.now() + 120_000).toUTCString();
  const response = new Response('rate limited', {
    status: 429,
    headers: { 'retry-after': future },
  });

  const error = await captureError(clientReturning(response).listAssets());

  assert.equal(error.status, 429);
  assert.equal(error.body, 'rate limited');
  assert.ok(error.retryAfter !== undefined);
  assert.ok(error.retryAfter >= 118 && error.retryAfter <= 120);
});

test('ApiError constructor accepts explicit options and falls back to headers (#1212)', () => {
  const headers = new Headers({ 'x-request-id': 'from-header', 'retry-after': '7' });
  const fromHeaders = new ApiError(500, 'oops', { headers });
  assert.equal(fromHeaders.requestId, 'from-header');
  assert.equal(fromHeaders.retryAfter, 7);

  const explicit = new ApiError(500, null, {
    headers,
    requestId: 'explicit-id',
    retryAfter: 99,
  });
  assert.equal(explicit.requestId, 'explicit-id');
  assert.equal(explicit.retryAfter, 99);
});

test('successful requests still return parsed JSON (#1212)', async () => {
  const payload = { data: [], pagination: { total: 0, page: 1, limit: 20, totalPages: 0 } };
  const response = new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

  const result = await clientReturning(response).listAssets();
  assert.deepEqual(result, payload);
});
