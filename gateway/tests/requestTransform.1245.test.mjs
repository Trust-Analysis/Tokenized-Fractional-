import assert from 'node:assert/strict';
import {
  TRANSFORMATIONS,
  UnsupportedMediaTypeError,
  enforceSupportedContentType,
} from '../middleware/requestTransform.js';

assert.throws(
  () => TRANSFORMATIONS.xmlToJson('<root><item>1</item></root>'),
  (err) => err instanceof UnsupportedMediaTypeError && err.statusCode === 415,
);

assert.throws(
  () => TRANSFORMATIONS.jsonToXml({ item: 1 }),
  (err) => err instanceof UnsupportedMediaTypeError && err.statusCode === 415,
);

const middleware = enforceSupportedContentType(['application/json']);

let statusCode = 200;
let payload = null;
let nextCalled = false;

const res = {
  status(code) {
    statusCode = code;
    return this;
  },
  json(body) {
    payload = body;
    return this;
  },
};

middleware(
  { headers: { 'content-type': 'application/xml; charset=utf-8' }, requestId: 'req-1' },
  res,
  () => {
    nextCalled = true;
  },
);

assert.equal(nextCalled, false);
assert.equal(statusCode, 415);
assert.equal(payload.code, 'UNSUPPORTED_MEDIA_TYPE');

statusCode = 200;
payload = null;
middleware(
  { headers: { 'content-type': 'application/json' }, requestId: 'req-2' },
  res,
  () => {
    nextCalled = true;
  },
);
assert.equal(nextCalled, true);
assert.equal(statusCode, 200);

console.log('PASS: gateway XML removal and 415 middleware checks');
