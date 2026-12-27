'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { addPendingDuoInvite, consumePendingDuoInvite } = require('../server-duo-invites.cjs');

test('duo invitation can be consumed only by the intended account pair in the same room', () => {
  const store = new Map();
  assert.equal(addPendingDuoInvite(store, { roomCode: 'ROOM1', fromId: 10, toId: 20, now: 1000 }), true);
  assert.equal(consumePendingDuoInvite(store, { roomCode: 'ROOM2', fromId: 10, toId: 20, now: 1100 }), false);
  assert.equal(consumePendingDuoInvite(store, { roomCode: 'ROOM1', fromId: 20, toId: 10, now: 1100 }), false);
  assert.equal(consumePendingDuoInvite(store, { roomCode: 'ROOM1', fromId: 10, toId: 20, now: 1100 }), true);
  assert.equal(consumePendingDuoInvite(store, { roomCode: 'ROOM1', fromId: 10, toId: 20, now: 1200 }), false);
});

test('duo invitation expires after the configured time to live', () => {
  const store = new Map();
  assert.equal(addPendingDuoInvite(store, { roomCode: 'ROOM1', fromId: 10, toId: 20, now: 1000 }), true);
  assert.equal(consumePendingDuoInvite(store, { roomCode: 'ROOM1', fromId: 10, toId: 20, now: 61001 }), false);
  assert.equal(store.size, 0);
});

test('duo invitation helper rejects invalid account IDs and self-invites', () => {
  const store = new Map();
  assert.equal(addPendingDuoInvite(store, { roomCode: 'ROOM1', fromId: 0, toId: 20, now: 1000 }), false);
  assert.equal(addPendingDuoInvite(store, { roomCode: 'ROOM1', fromId: 10, toId: 10, now: 1000 }), false);
  assert.equal(consumePendingDuoInvite(store, { roomCode: 'ROOM1', fromId: 10, toId: 20, now: 1000 }), false);
});
