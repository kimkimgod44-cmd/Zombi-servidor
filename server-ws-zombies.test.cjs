'use strict';

const assert = require('node:assert/strict');
const { sanitizeZombieSnapshot, acceptHostZombieSnapshot } = require('./server-ws-zombies.cjs');

const valid = [[2, 1, 0, 4, 0.2, 'z_test_1', 110]];
assert.deepEqual(sanitizeZombieSnapshot(valid), valid);
assert.equal(sanitizeZombieSnapshot('not-an-array'), null);
const oversized = Array.from({ length: 41 }, (_, i) => [2, i, 0, 4, 0, `z_${i}`, 10]);
assert.equal(sanitizeZombieSnapshot(oversized), null);
assert.equal(sanitizeZombieSnapshot([[9, 1, 0, 4, 0, 'z_bad', 10]]), null);
assert.equal(sanitizeZombieSnapshot([[2, 1, 0, 4, 0, 'z_dup', 10], [2, 1, 0, 4, 0, 'z_dup', 10]]), null);

const room = { host: 'host-1', started: true, zombies: [], zombieSeq: 0, zombieUpdatedAt: 0 };
assert.equal(acceptHostZombieSnapshot(room, 'player-2', valid, 1000), null);
const accepted = acceptHostZombieSnapshot(room, 'host-1', valid, 1000);
assert.equal(accepted.seq, 1);
assert.deepEqual(room.zombies, valid);
assert.equal(acceptHostZombieSnapshot(room, 'host-1', valid, 1050), null);
const next = acceptHostZombieSnapshot(room, 'host-1', [], 1200);
assert.equal(next.seq, 2);
assert.deepEqual(next.zombies, []);
console.log('server-ws-zombies: all tests passed');
