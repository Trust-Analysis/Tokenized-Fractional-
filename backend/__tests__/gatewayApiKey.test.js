// Copyright (c) 2026 Tokenized Fractional RWA Marketplace Contributors
// SPDX-License-Identifier: MIT

import { describe, it, expect, beforeAll, jest } from '@jest/globals';

function makeReq(ip, apiKey) {
  return {
    ip,
    headers: apiKey === undefined ? {} : { 'x-api-key': apiKey },
  };
}

function makeRes() {
  const res = {
    statusCode: null,
    body: null,
    headers: {},
  };
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body) => {
    res.body = body;
    return res;
  };
  res.set = (name, value) => {
    res.headers[name] = value;
    return res;
  };
  return res;
}

describe('Gateway API key authentication', () => {
  let validateApiKey;

  beforeAll(async () => {
    process.env.JWT_SECRET = 'x'.repeat(32);
    process.env.VALID_API_KEYS = 'a'.repeat(40);
    ({ validateApiKey } = await import('../../gateway/middleware/authentication.js'));
  });

  it('returns one generic 401 for missing, malformed, and unknown keys', () => {
    const malformed = makeRes();
    const unknown = makeRes();
    const missing = makeRes();

    validateApiKey(makeReq('10.0.0.1', 'short'), malformed, () => {});
    validateApiKey(makeReq('10.0.0.2', 'b'.repeat(40)), unknown, () => {});
    validateApiKey(makeReq('10.0.0.3'), missing, () => {});

    expect(malformed.statusCode).toBe(401);
    expect(unknown.statusCode).toBe(401);
    expect(missing.statusCode).toBe(401);
    expect(malformed.body).toEqual(unknown.body);
    expect(unknown.body).toEqual(missing.body);
    expect(malformed.body.code).toBe('INVALID_API_KEY');
  });

  it('throttles repeated API key failures by client', () => {
    let lastResponse;
    for (let i = 0; i < 10; i++) {
      lastResponse = makeRes();
      validateApiKey(makeReq('10.0.0.4', 'c'.repeat(40)), lastResponse, () => {});
      expect(lastResponse.statusCode).toBe(401);
    }

    expect(lastResponse.headers['Retry-After']).toBeDefined();

    const validButThrottled = makeRes();
    const next = jest.fn();
    validateApiKey(makeReq('10.0.0.4', 'a'.repeat(40)), validButThrottled, next);

    expect(validButThrottled.statusCode).toBe(401);
    expect(validButThrottled.body).toEqual(lastResponse.body);
    expect(next).not.toHaveBeenCalled();
  });
});
