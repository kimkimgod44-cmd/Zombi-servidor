'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { transferClanLeadership } = require('../server-clan-leave.cjs');

test('rejects invalid clan or account IDs before issuing SQL', async () => {
  let called = false;
  const client = { query: async () => { called = true; } };
  await assert.rejects(() => transferClanLeadership(client, 0, 1), TypeError);
  await assert.rejects(() => transferClanLeadership(client, 1, -1), TypeError);
  assert.equal(called, false);
});

test('PostgreSQL: leader leaving transfers leadership to the earliest remaining member', {
  skip: !process.env.POSTGRES_TEST_URL
}, async () => {
  const { Pool } = require('pg');
  const schema = 'dh_clan_leave_' + randomBytes(6).toString('hex');
  const admin = new Pool({ connectionString: process.env.POSTGRES_TEST_URL });
  let pool;
  try {
    await admin.query('CREATE SCHEMA "' + schema + '"');
    pool = new Pool({
      connectionString: process.env.POSTGRES_TEST_URL,
      options: '-c search_path=' + schema
    });
    await pool.query(`
      CREATE TABLE users (id INTEGER PRIMARY KEY);
      CREATE TABLE clans (id INTEGER PRIMARY KEY, leader_id INTEGER REFERENCES users(id));
      CREATE TABLE clan_members (
        user_id INTEGER PRIMARY KEY REFERENCES users(id),
        clan_id INTEGER NOT NULL REFERENCES clans(id),
        joined_at TIMESTAMPTZ
      );
      INSERT INTO users (id) VALUES (1), (2), (3);
      INSERT INTO clans (id, leader_id) VALUES (10, 1);
      INSERT INTO clan_members (user_id, clan_id, joined_at)
      VALUES (1, 10, '2026-01-01T00:00:00Z'),
             (2, 10, '2026-01-02T00:00:00Z'),
             (3, 10, '2026-01-03T00:00:00Z')
    `);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM clan_members WHERE user_id = $1 AND clan_id = $2', [1, 10]);
      await transferClanLeadership(client, 10, 1);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    const result = await pool.query('SELECT leader_id FROM clans WHERE id = 10');
    assert.equal(result.rows[0].leader_id, 2);
  } finally {
    if (pool) await pool.end();
    await admin.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
    await admin.end();
  }
});
