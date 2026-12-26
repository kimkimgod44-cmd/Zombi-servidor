'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('PostgreSQL: login lookup isolates handles, emails and unique nicknames', {
  skip: !process.env.POSTGRES_TEST_URL
}, async () => {
  const { Pool } = require('pg');
  const { randomBytes } = require('node:crypto');
  const { findAuthUser } = require('../server-auth-lookup.cjs');
  const schema = 'dh_auth_test_' + randomBytes(6).toString('hex');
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
        handle TEXT UNIQUE,
        email TEXT UNIQUE,
        username TEXT NOT NULL,
        password_hash TEXT
      )
    `);
    await pool.query(
      'INSERT INTO users (id, handle, email, username, password_hash) VALUES ($1, $2, $3, $4, $5), ($6, $7, $8, $9, $10)',
      [101, 'YumiTikt', 'yumi@example.test', 'Yumi-Creador', 'hash-a',
       202, 'Kary305', 'kary@example.test', 'Kary', 'hash-b']
    );

    const byHandle = await findAuthUser(pool, 'yUMItIKT');
    assert.equal(byHandle.id, 101);
    assert.equal(byHandle.password_hash, 'hash-a');

    const byEmail = await findAuthUser(pool, 'KARY@EXAMPLE.TEST');
    assert.equal(byEmail.id, 202);

    const byNickname = await findAuthUser(pool, 'Yumi-Creador');
    assert.equal(byNickname.id, 101);

    await pool.query(
      'INSERT INTO users (id, handle, email, username, password_hash) VALUES ($1, $2, $3, $4, $5)',
      [303, 'ThirdUser', 'third@example.test', 'Yumi-Creador', 'hash-c']
    );
    assert.equal(await findAuthUser(pool, 'Yumi-Creador'), null);
    assert.equal(await findAuthUser(pool, 'missing-user'), null);
    assert.equal(await findAuthUser(pool, '   '), null);
  } finally {
    if (pool) await pool.end();
    await admin.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
    await admin.end();
  }
});
