'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { markPlayerDowned, clearPlayerDowned, canRevivePlayer } = require('../server-revive.cjs');

test('accepts valid downed coordinates and rejects invalid coordinates', () => {
  const player = { x: 0, z: 0 };
  assert.equal(markPlayerDowned(player, { x: 2, z: 3 }, 1000), true);
  assert.equal(player.downedAt, 1000);
  assert.equal(markPlayerDowned(player, { x: Infinity, z: 0 }, 2000), false);
  assert.equal(player.downedAt, 1000);
});

test('only a nearby connected teammate can revive a recently downed player', () => {
  const sender = { x: 1, z: 1 };
  const target = { x: 0, z: 0 };
  assert.equal(markPlayerDowned(target, { x: 0, z: 0 }, 1000), true);
  assert.equal(canRevivePlayer(sender, target, 2000, 3.4), true);
  sender.x = 20;
  assert.equal(canRevivePlayer(sender, target, 2000, 3.4), false);
  sender.x = 1;
  sender.downedAt = 1500;
  assert.equal(canRevivePlayer(sender, target, 2000, 3.4), false);
  sender.downedAt = null;
  target.disconnectedAt = 1800;
  assert.equal(canRevivePlayer(sender, target, 2000, 3.4), false);
});

test('expired downed state cannot be revived and clear resets the state', () => {
  const sender = { x: 0, z: 0 };
  const target = {};
  markPlayerDowned(target, { x: 0, z: 0 }, 1000);
  assert.equal(canRevivePlayer(sender, target, 31_001, 3.4), false);
  assert.equal(clearPlayerDowned(target), true);
  assert.equal(target.downedAt, null);
  assert.equal(canRevivePlayer(sender, target, 2000, 3.4), false);
});
