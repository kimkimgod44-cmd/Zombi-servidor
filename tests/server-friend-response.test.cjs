'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { validateFriendResponse } = require('../server-friend-response.cjs');

test('accepts only a bounded sender name and a boolean response', () => {
  assert.deepEqual(validateFriendResponse({ from: ' Kary305 ', accept: true }), {
    ok: true, from: 'Kary305', accept: true
  });
  assert.deepEqual(validateFriendResponse({ from: 'YumiTikt', accept: false }), {
    ok: true, from: 'YumiTikt', accept: false
  });
});

test('rejects truthy strings, missing decisions and oversized sender names', () => {
  assert.equal(validateFriendResponse({ from: 'Kary305', accept: 'false' }).ok, false);
  assert.equal(validateFriendResponse({ from: 'Kary305' }).ok, false);
  assert.equal(validateFriendResponse({ from: 'x'.repeat(41), accept: true }).ok, false);
  assert.equal(validateFriendResponse(null).ok, false);
});
