'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  sanitizeZombieSnapshot,
  acceptHostZombieSnapshot
} = require('../server-ws-zombies.cjs');

function zombie(id = 'z-1', overrides = {}) {
  return [0, 1, 2, 3, 0.5, id, 100, ...Object.values(overrides)];
}

test('sanitizes a valid snapshot and keeps only the documented seven fields', () => {
  const input = [[0, 1, 2, 3, 0.5, 'z-1', 100]];
  assert.deepEqual(sanitizeZombieSnapshot(input), input);
});

test('rejects malformed rows, duplicate ids, invalid types and out-of-range values', () => {
  assert.equal(sanitizeZombieSnapshot(null), null);
  assert.equal(sanitizeZombieSnapshot([[0, 1, 2]]), null);
  assert.equal(sanitizeZombieSnapshot([[0, 1, 2, 3, 0, 'z', 100], [0, 1, 2, 3, 0, 'z', 90]]), null);
  assert.equal(sanitizeZombieSnapshot([[99, 1, 2, 3, 0, 'z', 100]]), null);
  const oversized = Array.from({ length: 41 }, (_, i) => [0, i, 2, 3, 0, `z-${i}`, 100]);
  assert.equal(sanitizeZombieSnapshot(oversized), null);
  assert.equal(sanitizeZombieSnapshot([[0, 100001, 2, 3, 0, 'z', 100]]), null);
});

test('only the active room host can publish after the match starts', () => {
  const room = { host: 'player-1', started: true, zombieUpdatedAt: 0, zombieSeq: 0, zombies: [] };
  assert.equal(acceptHostZombieSnapshot(room, 'player-2', [[0, 1, 2, 3, 0, 'z', 100]], 1000), null);
  room.started = false;
  assert.equal(acceptHostZombieSnapshot(room, 'player-1', [[0, 1, 2, 3, 0, 'z', 100]], 1000), null);
  room.started = true;
  const accepted = acceptHostZombieSnapshot(room, 'player-1', [[0, 1, 2, 3, 0, 'z', 100]], 1000);
  assert.equal(accepted.seq, 1);
  assert.equal(room.zombies.length, 1);
});

test('throttles snapshots and increments sequence for accepted updates', () => {
  const room = { host: 'player-1', started: true, zombieUpdatedAt: 1000, zombieSeq: 4, zombies: [] };
  const snapshot = [[0, 1, 2, 3, 0, 'z-2', 90]];
  assert.equal(acceptHostZombieSnapshot(room, 'player-1', snapshot, 1050), null);
  const accepted = acceptHostZombieSnapshot(room, 'player-1', snapshot, 1100);
  assert.equal(accepted.seq, 5);
  assert.deepEqual(accepted.zombies, snapshot);
});
