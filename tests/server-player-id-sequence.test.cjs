'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createNextPlayerId } = require('../server-player-id.cjs');

test('formats new player IDs sequentially after reserved accounts', async () => {
  const values = [4, 5, 12, 9999];
  const pool = { query: async () => ({ rows: [{ n: values.shift() }] }) };
  assert.equal(await createNextPlayerId(pool), 'CX-0000-0004');
  assert.equal(await createNextPlayerId(pool), 'CX-0000-0005');
  assert.equal(await createNextPlayerId(pool), 'CX-0000-0012');
  assert.equal(await createNextPlayerId(pool), 'CX-0000-9999');
});

test('rejects invalid sequence values and missing database connection', async () => {
  for (const n of [null, 0, 3, 10000, 1.5, 'NaN']) {
    await assert.rejects(() => createNextPlayerId({ query: async () => ({ rows: [{ n }] }) }));
  }
  await assert.rejects(() => createNextPlayerId(null), TypeError);
});
