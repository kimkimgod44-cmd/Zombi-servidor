'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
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

test('fresh sequence initialization preserves CX-0000-0004 as the first generated ID', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const migration = fs.readFileSync(path.join(__dirname, '..', 'migrations', '20261226_player_ids_known_accounts.sql'), 'utf8');
  for (const source of [server, migration]) {
    assert.ok(source.includes('GREATEST((SELECT last_value FROM '), 'sequence must preserve the current sequence value');
    assert.ok(source.includes('(SELECT is_called FROM '), 'sequence must preserve whether its current value has been used');
    assert.ok(!source.includes('), 3), true'), 'fresh sequence must not be marked as already used');
  }
  assert.ok(server.includes('CREATE SEQUENCE IF NOT EXISTS player_id_seq START WITH 4 INCREMENT BY 1'));
  assert.ok(migration.includes('CREATE SEQUENCE IF NOT EXISTS public.player_id_seq START WITH 4 INCREMENT BY 1'));
});
