'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { findAuthUser } = require('../server-auth-lookup.cjs');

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

test('login lookup finds an account by handle or email first', async () => {
  const account = { id: 1, handle: 'YumiTikt' };
  const pool = fakePool([[account]]);
  assert.equal(await findAuthUser(pool, 'YumiTikt'), account);
  assert.equal(pool.calls.length, 1);
  assert.match(pool.calls[0].sql, /lower\(handle\).*lower\(email\)/);
});

test('login lookup falls back to a unique nickname', async () => {
  const account = { id: 2, username: 'Kary305' };
  const pool = fakePool([[], [account]]);
  assert.equal(await findAuthUser(pool, 'Kary305'), account);
  assert.equal(pool.calls.length, 2);
  assert.match(pool.calls[1].sql, /lower\(username\)/);
  assert.deepEqual(pool.calls[1].params, ['Kary305']);
});

test('login lookup rejects ambiguous nicknames', async () => {
  const pool = fakePool([[], [{ id: 1 }, { id: 2 }]]);
  assert.equal(await findAuthUser(pool, 'shared-name'), null);
  assert.equal(pool.calls.length, 2);
});

test('login lookup skips the database for a blank identifier', async () => {
  const pool = fakePool([]);
  assert.equal(await findAuthUser(pool, '  '), null);
  assert.equal(pool.calls.length, 0);
});


test('login lookup rejects identifiers that match multiple handles or emails', async () => {
  const pool = fakePool([[{ id: 1, handle: 'same' }, { id: 2, email: 'same' }]]);
  assert.equal(await findAuthUser(pool, 'same'), null);
  assert.equal(pool.calls.length, 1);
  assert.match(pool.calls[0].sql, /LIMIT 2/);
});
