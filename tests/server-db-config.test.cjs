const test = require('node:test');
const assert = require('node:assert/strict');
const { createDatabaseConfig, normalizeDatabaseUrl } = require('../server-db-config.cjs');

test('defaults to the existing public schema without a duplicate fallback', () => {
  const config = createDatabaseConfig('postgresql://example.invalid/db');
  assert.equal(config.options, '-c search_path=public');
});

test('uses a dedicated schema and verifies PostgreSQL TLS', () => {
  const config = createDatabaseConfig('postgresql://example.invalid/db?sslmode=require', 'dead_horizon_stage');
  assert.equal(new URL(config.connectionString).searchParams.get('sslmode'), 'verify-full');
  assert.deepEqual(config.ssl, { rejectUnauthorized: true });
  assert.equal(config.options, '-c search_path=dead_horizon_stage,public');
});
test('disables TLS only without a configured database URL', () => {
  assert.equal(createDatabaseConfig('').ssl, false);
});
test('rejects unsafe schema names', () => {
  assert.throws(() => createDatabaseConfig('postgresql://example.invalid/db', 'stage; DROP SCHEMA public'), TypeError);
});
test('preserves unrelated PostgreSQL URL parameters', () => {
  const normalized = new URL(normalizeDatabaseUrl('postgresql://example.invalid/db?sslmode=prefer&application_name=dead-horizon'));
  assert.equal(normalized.searchParams.get('sslmode'), 'verify-full');
  assert.equal(normalized.searchParams.get('application_name'), 'dead-horizon');
});

test('does not fall back to public tables in an explicitly isolated schema', () => {
  const config = createDatabaseConfig('postgresql://example.invalid/db', 'dead_horizon_stage', false);
  assert.equal(config.options, '-c search_path=dead_horizon_stage');
});
