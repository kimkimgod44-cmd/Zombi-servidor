'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRateLimiter } = require('../server-rate-limit.cjs');

function request(accountId) {
  return {
    headers: {},
    ip: '203.0.113.10',
    originalUrl: '/api/leaderboard/submit',
    method: 'POST',
    accountId
  };
}

function response() {
  return {
    headers: {},
    statusCode: 200,
    body: null,
    setHeader(name, value) { this.headers[name] = value; return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

test('leaderboard rate-limit keys isolate accounts sharing one IP', () => {
  let now = 1_000;
  const limiter = createRateLimiter({
    windowMs: 60_000,
    max: 1,
    now: () => now,
    keyGenerator: (req) => `leaderboard:account:${req.accountId}`
  });

  const firstAccountFirstRequest = response();
  let firstNext = 0;
  limiter(request(101), firstAccountFirstRequest, () => { firstNext += 1; });
  assert.equal(firstNext, 1);

  const secondAccountRequest = response();
  let secondNext = 0;
  limiter(request(202), secondAccountRequest, () => { secondNext += 1; });
  assert.equal(secondNext, 1);
  assert.equal(secondAccountRequest.statusCode, 200);

  const firstAccountSecondRequest = response();
  let blockedNext = 0;
  limiter(request(101), firstAccountSecondRequest, () => { blockedNext += 1; });
  assert.equal(blockedNext, 0);
  assert.equal(firstAccountSecondRequest.statusCode, 429);
});

test('leaderboard rate-limit buckets reset after their window', () => {
  let now = 1_000;
  const limiter = createRateLimiter({
    windowMs: 1_000,
    max: 1,
    now: () => now,
    keyGenerator: (req) => `account:${req.accountId}`
  });
  const first = response();
  limiter(request(7), first, () => {});
  assert.equal(first.statusCode, 200);

  const blocked = response();
  limiter(request(7), blocked, () => {});
  assert.equal(blocked.statusCode, 429);

  now += 1_001;
  const reset = response();
  let next = 0;
  limiter(request(7), reset, () => { next += 1; });
  assert.equal(next, 1);
  assert.equal(reset.statusCode, 200);
});
