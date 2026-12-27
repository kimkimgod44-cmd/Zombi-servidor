'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('PostgreSQL: friend listing never returns another account private relations', {
  skip: !process.env.POSTGRES_TEST_URL
}, async () => {
  const { Pool } = require('pg');
  const { randomBytes } = require('node:crypto');
  const { listFriendRelations } = require('../server-friends-query.cjs');
  const schema = 'dh_friends_test_' + randomBytes(6).toString('hex');
  const admin = new Pool({ connectionString: process.env.POSTGRES_TEST_URL });
  let pool;
  try {
    await admin.query('CREATE SCHEMA "' + schema + '"');
    pool = new Pool({
      connectionString: process.env.POSTGRES_TEST_URL,
      options: '-c search_path=' + schema
    });
    await pool.query(`
      CREATE TABLE users (
        id INTEGER PRIMARY KEY,
        username TEXT NOT NULL,
        player_id TEXT
      );
      CREATE TABLE friend_requests (
        id SERIAL PRIMARY KEY,
        from_user_id INTEGER REFERENCES users(id),
        to_user_id INTEGER REFERENCES users(id),
        from_name TEXT NOT NULL,
        to_name TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.query(
      'INSERT INTO users (id, username, player_id) VALUES (1, $1, $2), (2, $3, $4), (3, $5, $6), (4, $7, $8)',
      ['YumiTikt', 'CX-0001', 'Kary305', 'CX-0002', 'OtherA', 'CX-0003', 'OtherB', 'CX-0004']
    );
    await pool.query(
      `INSERT INTO friend_requests (from_user_id, to_user_id, from_name, to_name, status)
       VALUES (1, 2, 'legacy-yumi', 'legacy-kary', 'aceptada'),
              (3, 4, 'OtherA', 'OtherB', 'enviada'),
              (2, 3, 'Kary305', 'OtherA', 'enviada')`
    );

    const yumi = await listFriendRelations(pool, 1);
    const kary = await listFriendRelations(pool, 2);
    const otherA = await listFriendRelations(pool, 3);

    assert.equal(yumi.length, 1);
    assert.deepEqual(yumi[0], {
      from_name: 'YumiTikt', to_name: 'Kary305',
      from_id: 'CX-0001', to_id: 'CX-0002', status: 'aceptada'
    });
    assert.equal(kary.length, 2);
    assert.equal(otherA.length, 2);
    assert.ok(!yumi.some(row => row.from_name === 'OtherA' || row.to_name === 'OtherB'));
  } finally {
    if (pool) await pool.end();
    await admin.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
    await admin.end();
  }
});
