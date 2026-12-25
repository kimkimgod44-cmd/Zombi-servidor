'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { findUniqueSocketRecipient } = require('../server-ws-routing.cjs');

const OPEN = 1;
const socket = (readyState = OPEN) => ({ readyState });
const client = (id, username) => ({ id, username });

test('routes by stable socket player ID when supplied', () => {
  const sender = socket();
  const target = socket();
  const result = findUniqueSocketRecipient(
    [[sender, client('p_sender', 'A')], [target, client('p_target', 'B')]],
    { sender, targetId: 'p_target', openState: OPEN }
  );
  assert.equal(result[0], target);
});

test('routes by username only when exactly one online room member matches', () => {
  const target = socket();
  const result = findUniqueSocketRecipient(
    [[target, client('p_target', 'PlayerB')]],
    { targetUsername: 'playerb', openState: OPEN }
  );
  assert.equal(result[0], target);
});

test('rejects ambiguous usernames instead of sending signaling to multiple accounts', () => {
  const result = findUniqueSocketRecipient(
    [[socket(), client('p_1', 'SameName')], [socket(), client('p_2', 'samename')]],
    { targetUsername: 'SameName', openState: OPEN }
  );
  assert.equal(result, null);
});

test('does not route to sender, closed sockets, or missing targets', () => {
  const sender = socket();
  const closed = socket(3);
  const result = findUniqueSocketRecipient(
    [[sender, client('p_1', 'A')], [closed, client('p_2', 'B')]],
    { sender, targetUsername: 'B', openState: OPEN }
  );
  assert.equal(result, null);
  assert.equal(findUniqueSocketRecipient([], { targetUsername: 'nobody' }), null);
});
