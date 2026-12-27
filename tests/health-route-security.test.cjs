'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

test('public health endpoint exposes only a bounded database status reason', () => {
  const start = server.indexOf("app.get('/api/health'");
  const end = server.indexOf('// ========================================================', start + 10);
  const route = server.slice(start, end);
  assert.notEqual(start, -1, 'health route exists');
  assert.notEqual(end, -1, 'health route boundary exists');
  assert.match(route, /status:\s*ready\s*\?\s*'online'\s*:\s*'degraded'/);
  assert.match(route, /database:\s*ready\s*\?\s*'ready'\s*:\s*'unavailable'/);
  assert.match(route, /reason:\s*ready\s*\?\s*null\s*:\s*\(dbInitError\s*\|\|\s*'db_not_configured'\)/);
  assert.doesNotMatch(route, /err\.message|missingColumns|DATABASE_URL|connectionString/i);
  assert.match(server, /dbInitError\s*=\s*err\.code\s*===\s*'INCOMPATIBLE_USERS_SCHEMA'\s*\?\s*'schema_incompatible'\s*:\s*'initialization_failed'/);
});
