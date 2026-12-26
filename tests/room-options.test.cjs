'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeRoomOptions } = require('../room-options.cjs');

test('normalizes supported room map and difficulty', () => {
  assert.deepEqual(normalizeRoomOptions({ map: 'nexterra', difficulty: 'dificil' }), {
    mode: 'cooperativo', map: 'nexterra', difficulty: 'dificil'
  });
});

test('falls back to safe defaults for untrusted room options', () => {
  assert.deepEqual(normalizeRoomOptions({ map: '../secret', difficulty: 'nightmare' }), {
    mode: 'cooperativo', map: 'original', difficulty: 'normal'
  });
});
