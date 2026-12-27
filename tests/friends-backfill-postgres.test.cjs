'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('PostgreSQL: legacy friend IDs are backfilled only for unique usernames', {
  skip: !process.env.POSTGRES_TEST_URL
}, async () => {
  const { Pool } = require('pg');
  const { randomBytes } = require('node:crypto');
  const schema = 'dh_friend_backfill_' + randomBytes(6).toString('hex');
  const admin = new Pool({ connectionString: process.env.POSTGRES_TEST_URL });
  let pool;
  try {
    await admin.query('CREATE SCHEMA "' + schema + '"');
    pool = new Pool({
      connectionString: process.env.POSTGRES_TEST_URL,
      options: '-c search_path=' + schema
    });
    await pool.query(`
      CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL);
      CREATE TABLE friend_requests (
        id INTEGER PRIMARY KEY,
        from_name TEXT NOT NULL,
        to_name TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        from_user_id INTEGER,
        to_user_id INTEGER
      )
    `);
    await pool.query(
      'INSERT INTO users (id, username) VALUES (1, $1), (2, $2), (3, $3), (4, $4)',
      ['YumiTikt', 'Kary305', 'Duplicate', 'duplicate']
    );
    await pool.query(`
      INSERT INTO friend_requests (id, from_name, to_name, status, from_user_id, to_user_id)
      VALUES
        (1, 'YumiTikt', 'Kary305', 'aceptada', NULL, NULL),
        (2, 'YumiTikt', 'Duplicate', 'enviada', NULL, NULL),
        (3, 'Kary305', 'Unknown', 'enviada', 2, NULL),
        (4, 'Unknown', 'YumiTikt', 'rechazada', NULL, NULL)
    `);

    const migration = fs.readFileSync(
      path.join(__dirname, '..', 'migrations', '20261226_backfill_friend_account_ids.sql'),
      'utf8'
    );
    await pool.query(migration);

    const result = await pool.query(
      'SELECT id, from_name, to_name, status, from_user_id, to_user_id FROM friend_requests ORDER BY id'
    );
    assert.deepEqual(result.rows, [
      { id: 1, from_name: 'YumiTikt', to_name: 'Kary305', status: 'aceptada', from_user_id: 1, to_user_id: 2 },
      { id: 2, from_name: 'YumiTikt', to_name: 'Duplicate', status: 'enviada', from_user_id: 1, to_user_id: null },
      { id: 3, from_name: 'Kary305', to_name: 'Unknown', status: 'enviada', from_user_id: 2, to_user_id: null },
      { id: 4, from_name: 'Unknown', to_name: 'YumiTikt', status: 'rechazada', from_user_id: null, to_user_id: 1 }
    ]);
  } finally {
    if (pool) await pool.end();
    await admin.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
    await admin.end();
  }
});
