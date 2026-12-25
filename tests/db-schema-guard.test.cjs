const test = require('node:test');
const assert = require('node:assert/strict');
const { validateUsersSchema } = require('../db-schema-guard.cjs');

test('accepts the account schema expected by the API', () => {
  const result = validateUsersSchema(['id', 'email', 'password_hash', 'username', 'verified']);
  assert.deepEqual(result, { compatible: true, missing: [] });
});

test('detects a legacy users table if it is ever placed in the application schema', () => {
  const result = validateUsersSchema(['name_lc', 'name', 'salt', 'hash', 'token', 'kills']);
  assert.equal(result.compatible, false);
  assert.deepEqual(result.missing, ['id', 'email', 'password_hash', 'username']);
});
