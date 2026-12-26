'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { duplicateFriendRequestMessage } = require('../server-friend-request-state.cjs');

test('duplicate friend request direction uses immutable account IDs, not display names', () => {
  const outgoing = { from_user_id: 101, from_name: 'OldYumiName' };
  const incoming = { from_user_id: 202, from_name: 'OldKaryName' };

  assert.equal(duplicateFriendRequestMessage(outgoing, 101), 'Ya enviaste una solicitud a ese jugador.');
  assert.equal(duplicateFriendRequestMessage(incoming, 101), 'Ese jugador ya te envió una solicitud.');
});

test('duplicate friend request direction rejects invalid identities', () => {
  assert.throws(() => duplicateFriendRequestMessage({ from_user_id: null }, 101), TypeError);
  assert.throws(() => duplicateFriendRequestMessage({ from_user_id: 101 }, 0), TypeError);
});
