'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { listClanMemberAccountIds, isClanWarRecipient } = require('../server-clan-war.cjs');

test('clan membership lookup is scoped to the authenticated account ID', async () => {
  let captured;
  const pool = { query: async (sql, params) => {
    captured = { sql, params };
    return { rows: [{ user_id: 7 }, { user_id: '8' }, { user_id: 0 }, { user_id: 'bad' }, { user_id: 7 }] };
  } };
  const ids = await listClanMemberAccountIds(pool, '7');
  assert.deepEqual(captured.params, [7]);
  assert.match(captured.sql, /owner\.user_id = \$1/);
  assert.deepEqual([...ids], [7, 8]);
});

test('clan membership lookup rejects invalid account identities', async () => {
  await assert.rejects(() => listClanMemberAccountIds({ query() {} }, 0), /Invalid clan account ID/);
});

test('war notices only reach other authenticated members by account ID', () => {
  const allowed = new Set([7, 8]);
  const sender = {};
  assert.equal(isClanWarRecipient({ authenticated: true, accountId: 8 }, allowed, sender, {}), true);
  assert.equal(isClanWarRecipient({ authenticated: true, accountId: 9 }, allowed, sender, {}), false);
  assert.equal(isClanWarRecipient({ authenticated: false, accountId: 8 }, allowed, sender, {}), false);
  assert.equal(isClanWarRecipient({ authenticated: true, accountId: 8 }, allowed, sender, sender), false);
  assert.equal(isClanWarRecipient({ authenticated: true, accountId: 'bad' }, allowed, sender, {}), false);
});
