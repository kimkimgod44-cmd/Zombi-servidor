'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { saveIdentityClaims } = require('../server-identity-claims.cjs');

test('rejects invalid identity values before database writes', async () => {
  let called = false;
  const client = { query: async () => { called = true; } };
  await assert.rejects(() => saveIdentityClaims(client, 'CX-0000-0001', { nick: '' }), TypeError);
  await assert.rejects(() => saveIdentityClaims(client, 'CX-0000-0001', { other: 'value' }), TypeError);
  assert.equal(called, false);
});

test('PostgreSQL: updating nickname preserves the account name claim', {
  skip: !process.env.POSTGRES_TEST_URL
}, async () => {
  const { Pool } = require('pg');
  const schema = 'dh_identity_claims_' + randomBytes(6).toString('hex');
  const admin = new Pool({ connectionString: process.env.POSTGRES_TEST_URL });
  let pool;
  try {
    await admin.query('CREATE SCHEMA "' + schema + '"');
    pool = new Pool({ connectionString: process.env.POSTGRES_TEST_URL, options: '-c search_path=' + schema });
    await pool.query(`
      CREATE TABLE identity_claims (
        player_id TEXT NOT NULL,
        field TEXT NOT NULL,
        value TEXT NOT NULL
      );
      CREATE UNIQUE INDEX identity_claims_uq ON identity_claims (field, lower(value));
      INSERT INTO identity_claims (player_id, field, value)
      VALUES ('CX-0000-0001', 'name', 'YumiTikt'),
             ('CX-0000-0001', 'nick', 'Yumi-Creador')
    `);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await saveIdentityClaims(client, 'CX-0000-0001', { nick: 'NuevoApodo' });
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    const result = await pool.query('SELECT field, value FROM identity_claims WHERE player_id = $1 ORDER BY field', ['CX-0000-0001']);
    assert.deepEqual(result.rows, [
      { field: 'name', value: 'YumiTikt' },
      { field: 'nick', value: 'NuevoApodo' }
    ]);
  } finally {
    if (pool) await pool.end();
    await admin.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
    await admin.end();
  }
});
