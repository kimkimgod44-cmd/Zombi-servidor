'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveSocketIdentity } = require('../server-ws-auth.cjs');

test('uses the current database username, not the stale JWT username', async () => {
  const identity = await resolveSocketIdentity('valid-token', {
    verify: () => ({ id: 42, username: 'OldName' }),
    findUser: async (id) => ({ id, username: 'CurrentName' })
  });
  assert.deepEqual(identity, { accountId: 42, username: 'CurrentName' });
});

test('rejects a token for an account that no longer exists', async () => {
  await assert.rejects(
    resolveSocketIdentity('valid-token', {
      verify: () => ({ id: 42 }),
      findUser: async () => null
    }),
    /Account no longer exists/
  );
});

test('rejects malformed account IDs and missing dependencies', async () => {
  await assert.rejects(
    resolveSocketIdentity('valid-token', {
      verify: () => ({ id: 0 }),
      findUser: async () => ({ id: 0, username: 'Invalid' })
    }),
    /Invalid account identity/
  );
  await assert.rejects(resolveSocketIdentity('', {}), TypeError);
});

test('rejects database identity mismatches and blank usernames', async () => {
  await assert.rejects(
    resolveSocketIdentity('valid-token', {
      verify: () => ({ id: 42 }),
      findUser: async () => ({ id: 43, username: 'Other' })
    }),
    /Account no longer exists/
  );
  await assert.rejects(
    resolveSocketIdentity('valid-token', {
      verify: () => ({ id: 42 }),
      findUser: async () => ({ id: 42, username: '  ' })
    }),
    /valid username/
  );
});


test('requires a non-empty authenticated socket token', () => {
  const { requireSocketToken } = require('../server-ws-auth.cjs');
  assert.equal(requireSocketToken('  signed-token  '), 'signed-token');
  assert.throws(() => requireSocketToken(''), /Missing session token/);
  assert.throws(() => requireSocketToken('   '), /Missing session token/);
});

test('rejects accounts that are no longer verified', async () => {
  await assert.rejects(
    resolveSocketIdentity('valid-token', {
      verify: () => ({ id: 42 }),
      findUser: async (id) => ({ id, username: 'Player', verified: false })
    }),
    /Account is not verified/
  );
});
