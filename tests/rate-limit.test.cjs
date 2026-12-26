'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createRateLimiter } = require('../server-rate-limit.cjs');

function response() {
  return {
    headers: {}, code: 200, body: null,
    setHeader(key, value) { this.headers[key] = value; },
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

test('rate limiter bloquea exceso y vuelve a permitir tras la ventana', () => {
  let clock = 10_000, nextCount = 0;
  const limit = createRateLimiter({ windowMs: 1000, max: 2, now: () => clock });
  const req = { ip: '192.0.2.1', method: 'POST', originalUrl: '/api/auth/login' };
  const run = () => { const res = response(); limit(req, res, () => { nextCount++; }); return res; };
  assert.equal(run().code, 200);
  assert.equal(run().code, 200);
  const blocked = run();
  assert.equal(blocked.code, 429);
  assert.equal(blocked.headers['Retry-After'], '1');
  assert.equal(nextCount, 2);
  clock += 1001;
  assert.equal(run().code, 200);
  assert.equal(nextCount, 3);
});

test('rate limiter separa cuotas por ruta', () => {
  let nextCount = 0;
  const limit = createRateLimiter({ windowMs: 1000, max: 1, now: () => 5000 });
  const run = (path) => { const res = response(); limit({ ip: '192.0.2.1', method: 'POST', originalUrl: path }, res, () => nextCount++); return res; };
  assert.equal(run('/api/auth/login').code, 200);
  assert.equal(run('/api/auth/register').code, 200);
  assert.equal(run('/api/auth/login').code, 429);
  assert.equal(nextCount, 2);
});
