'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createSocketRateLimiter } = require('../server-ws-rate-limit.cjs');

test('limits messages within a window and allows again after expiry', () => {
  let now = 1000;
  const limiter = createSocketRateLimiter({ now: () => now });
  assert.equal(limiter.allow('account:1:chat', 2, 5000), true);
  assert.equal(limiter.allow('account:1:chat', 2, 5000), true);
  assert.equal(limiter.allow('account:1:chat', 2, 5000), false);
  now = 6000;
  assert.equal(limiter.allow('account:1:chat', 2, 5000), true);
});

test('isolates rate buckets by account and message category', () => {
  const limiter = createSocketRateLimiter({ now: () => 1000 });
  assert.equal(limiter.allow('account:1:dm', 1, 10000), true);
  assert.equal(limiter.allow('account:1:dm', 1, 10000), false);
  assert.equal(limiter.allow('account:2:dm', 1, 10000), true);
  assert.equal(limiter.allow('account:1:chat', 1, 10000), true);
});

test('bounds retained buckets to avoid unbounded memory growth', () => {
  const limiter = createSocketRateLimiter({ now: () => 1000, maxBuckets: 2 });
  limiter.allow('one', 5, 10000);
  limiter.allow('two', 5, 10000);
  limiter.allow('three', 5, 10000);
  assert.equal(limiter.allow('three', 5, 10000), true);
});
