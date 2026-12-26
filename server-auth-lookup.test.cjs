'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { findAuthUser } = require('./server-auth-lookup.cjs');

function fakePool(responses) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      const next = responses.shift();
      if (!next) throw new Error('Unexpected database query');
      return { rows: next };
    }
  };
}

test('finds account by handle or email without nickname fallback', async () => {
  const account = { id: 1, handle: 'YumiTikt' };
  const pool = fakePool([[account]]);
  assert.equal(await findAuthUser(pool, 'YumiTikt'), account);
  assert.equal(pool.calls.length, 1);
  assert.match(pool.calls[0].sql, /lower\(handle\).*lower\(email\)/);
});

test('falls back to a unique nickname', async () => {
  const account = { id: 2, username: 'Kary305' };
  const pool = fakePool([[], [account]]);
  assert.equal(await findAuthUser(pool, 'Kary305'), account);
  assert.equal(pool.calls.length, 2);
  assert.match(pool.calls[1].sql, /lower\(username\)/);
  assert.deepEqual(pool.calls[1].params, ['Kary305']);
});

test('rejects ambiguous nicknames instead of selecting the wrong account', async () => {
  const pool = fakePool([[], [{ id: 1 }, { id: 2 }]]);
  assert.equal(await findAuthUser(pool, 'shared-name'), null);
  assert.equal(pool.calls.length, 2);
});

test('does not query the database for a blank identifier', async () => {
  const pool = fakePool([]);
  assert.equal(await findAuthUser(pool, '  '), null);
  assert.equal(pool.calls.length, 0);
});
