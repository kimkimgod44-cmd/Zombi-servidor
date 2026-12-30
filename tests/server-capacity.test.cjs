'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { MAX_PLAYERS, activePlayers, fitsWithinLimit } = require('../server-capacity.cjs');

const fakeWss = (states) => ({ clients: new Set(states.map((readyState) => ({ readyState }))) });

test('límite del servidor es 100 jugadores', () => {
  assert.equal(MAX_PLAYERS, 100);
});

test('cuenta solo conexiones vivas (conectando o abiertas)', () => {
  assert.equal(activePlayers(fakeWss([1, 1, 0, 2, 3])), 3);
  assert.equal(activePlayers(null), 0);
});

test('el jugador 100 entra y el 101 no', () => {
  assert.equal(fitsWithinLimit(fakeWss(Array(100).fill(1))), true);
  assert.equal(fitsWithinLimit(fakeWss(Array(101).fill(1))), false);
});
