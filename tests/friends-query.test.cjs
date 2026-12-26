'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { listFriendRelations } = require('../server-friends-query.cjs');

test('friend listing is filtered by the authenticated immutable account ID', async () => {
  let call;
  const pool = { query: async (sql, params) => {
    call = { sql, params };
    return { rows: [{ from_name: 'YumiTikt', to_name: 'Kary305', status: 'aceptada' }] };
  }};
  const rows = await listFriendRelations(pool, '17');
  assert.deepEqual(call.params, [17]);
  assert.match(call.sql, /WHERE fr\.from_user_id = \$1 OR fr\.to_user_id = \$1/);
  assert.deepEqual(rows, [{ from_name: 'YumiTikt', to_name: 'Kary305', status: 'aceptada' }]);
});

test('friend listing rejects invalid account IDs without querying', async () => {
  let calls = 0;
  const pool = { query: async () => { calls++; return { rows: [] }; } };
  for (const id of [0, -1, NaN, 'not-an-id', Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(listFriendRelations(pool, id), TypeError);
  }
  assert.equal(calls, 0);
});
