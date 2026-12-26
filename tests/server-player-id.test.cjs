'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isValidPlayerId } = require('../server-player-id.cjs');

test('accepts standard account IDs and the single reserved custom ID', () => {
  assert.equal(isValidPlayerId('CX-0000-0002'), true);
  assert.equal(isValidPlayerId('CX-0000-0003'), true);
  assert.equal(isValidPlayerId('CX-CAR0-LlNA--01'), true);
});

test('rejects other custom suffixes, malformed IDs and non-strings', () => {
  for (const value of ['CX-0000-0002--02', 'CX-CAR0-LlNA--02', 'CX-CAR0-LlNA', 'cx-CAR0-LlNA--01', '', null, 123]) {
    assert.equal(isValidPlayerId(value), false);
  }
});
