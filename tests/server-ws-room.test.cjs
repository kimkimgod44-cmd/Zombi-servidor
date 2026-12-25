'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { checkRoomAdmission } = require('../server-ws-room.cjs');

const socket = () => ({});
const member = (accountId, authenticated = true) => ({ accountId, authenticated });

test('blocks a second authenticated session for the same account in one room', () => {
  const first = socket();
  assert.deepEqual(
    checkRoomAdmission([[first, member(42)]], { socket: socket(), accountId: 42, authenticated: true }, 8),
    { allowed: false, reason: 'duplicate_account' }
  );
});

test('allows distinct accounts and guests with the same visible name', () => {
  const first = socket();
  assert.deepEqual(
    checkRoomAdmission([[first, member(42)]], { socket: socket(), accountId: 43, authenticated: true }, 8),
    { allowed: true, reason: null }
  );
  assert.deepEqual(
    checkRoomAdmission([[first, member(42)]], { socket: socket(), authenticated: false }, 8),
    { allowed: true, reason: null }
  );
});

test('does not count the candidate socket twice and enforces room capacity', () => {
  const first = socket();
  assert.deepEqual(
    checkRoomAdmission([[first, member(42)]], { socket: first, accountId: 42, authenticated: true }, 1),
    { allowed: true, reason: null }
  );
  assert.deepEqual(
    checkRoomAdmission([[first, member(42)]], { socket: socket(), accountId: 43, authenticated: true }, 1),
    { allowed: false, reason: 'full' }
  );
});
