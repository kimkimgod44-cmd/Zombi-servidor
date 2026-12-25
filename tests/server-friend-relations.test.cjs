'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { removeFriendRelation } = require('../server-friend-relations.cjs');

test('removes either direction of a friendship by immutable account IDs', async () => {
  const calls = [];
  const client = { query: async (sql, params) => {
    calls.push({ sql, params });
    return { rowCount: 1, rows: [{ id: 12 }] };
  }};
  const result = await removeFriendRelation(client, 42, 17);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].params, [17, 42]);
  assert.match(calls[1].sql, /from_user_id = \$1 AND to_user_id = \$2/);
  assert.match(calls[1].sql, /from_user_id = \$2 AND to_user_id = \$1/);
  assert.deepEqual(calls[1].params, [42, 17]);
  assert.equal(result.rowCount, 1);
});

test('rejects invalid IDs and self-removal before issuing SQL', async () => {
  let calls = 0;
  const client = { query: async () => { calls++; } };
  await assert.rejects(removeFriendRelation(client, 0, 2), TypeError);
  await assert.rejects(removeFriendRelation(client, 2, 2), TypeError);
  await assert.rejects(removeFriendRelation(client, 2, NaN), TypeError);
  assert.equal(calls, 0);
});
