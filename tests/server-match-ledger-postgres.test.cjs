'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('PostgreSQL: separa cuentas, fusiona dos dispositivos y revierte fallos', {
  skip: !process.env.POSTGRES_TEST_URL
}, async () => {
  const { Pool } = require('pg');
  const { randomBytes } = require('node:crypto');
  const { saveMatchLedger } = require('../server-match-ledger-store.cjs');
  const schema = 'dh_test_' + randomBytes(6).toString('hex');
  const admin = new Pool({ connectionString: process.env.POSTGRES_TEST_URL });
  let pool;
  try {
    await admin.query('CREATE SCHEMA "' + schema + '"');
    pool = new Pool({
      connectionString: process.env.POSTGRES_TEST_URL,
      options: '-c search_path=' + schema
    });
    await pool.query('CREATE TABLE users (id INTEGER PRIMARY KEY)');
    await pool.query(`
      CREATE TABLE cloud_saves (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        save_slot VARCHAR(50) NOT NULL,
        save_data JSONB NOT NULL,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, save_slot)
      )
    `);
    await pool.query('INSERT INTO users (id) VALUES (101), (202)');
    await pool.query(
      "INSERT INTO cloud_saves (user_id, save_slot, save_data) VALUES (202, 'stats', $1::jsonb)",
      [JSON.stringify({ stats: { kills: 11, victories: 2 } })]
    );

    const run = (id, kills) => ({
      version: 1, legacy: {}, runs: {
        [id]: { runId: id, kills, days: 0, timeSeconds: 0, distance: 0, deathIds: [] }
      }
    });

    const first = await saveMatchLedger(pool, 101, run('device-a', 4));
    assert.equal(first.runs['device-a'].kills, 4);
    const secondAccount = await saveMatchLedger(pool, 202, run('device-b', 7));
    assert.equal(secondAccount.legacy.kills, 11);
    assert.equal(secondAccount.runs['device-b'].kills, 7);

    await Promise.all([
      saveMatchLedger(pool, 101, run('device-c', 5)),
      saveMatchLedger(pool, 101, run('device-d', 6))
    ]);
    const storedA = await pool.query(
      "SELECT save_data FROM cloud_saves WHERE user_id = 101 AND save_slot = 'stats-ledger'"
    );
    const storedB = await pool.query(
      "SELECT save_data FROM cloud_saves WHERE user_id = 202 AND save_slot = 'stats-ledger'"
    );
    assert.deepEqual(Object.keys(storedA.rows[0].save_data.runs).sort(), ['device-a', 'device-c', 'device-d']);
    assert.deepEqual(Object.keys(storedB.rows[0].save_data.runs), ['device-b']);
    assert.equal(storedA.rows[0].save_data.legacy.kills, 0);
    assert.equal(storedB.rows[0].save_data.legacy.kills, 11);

    await pool.query(`
      CREATE FUNCTION reject_ledger_update() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'forced integration-test rollback';
      END;
      $$
    `);
    await pool.query('CREATE TRIGGER reject_ledger_update BEFORE UPDATE ON cloud_saves FOR EACH ROW EXECUTE FUNCTION reject_ledger_update()');
    await assert.rejects(saveMatchLedger(pool, 101, run('rollback-run', 99)), /forced integration-test rollback/);
    await pool.query('DROP TRIGGER reject_ledger_update ON cloud_saves');
    const afterRollback = await pool.query(
      "SELECT save_data FROM cloud_saves WHERE user_id = 101 AND save_slot = 'stats-ledger'"
    );
    assert.equal(afterRollback.rows[0].save_data.runs['rollback-run'], undefined);
    assert.deepEqual(Object.keys(afterRollback.rows[0].save_data.runs).sort(), ['device-a', 'device-c', 'device-d']);
  } finally {
    if (pool) await pool.end();
    await admin.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
    await admin.end();
  }
});
