const test = require('node:test');
const assert = require('node:assert/strict');
const { MAX_COIN_BALANCE, safeCoinCredit } = require('../shop-economy.cjs');

test('credits coins while staying inside PostgreSQL INTEGER range', () => {
  assert.equal(safeCoinCredit(350, 100), 450);
  assert.equal(safeCoinCredit(MAX_COIN_BALANCE - 100, 100), MAX_COIN_BALANCE);
});

test('rejects credits that would overflow PostgreSQL INTEGER', () => {
  assert.equal(safeCoinCredit(MAX_COIN_BALANCE - 99, 100), null);
  assert.equal(safeCoinCredit(MAX_COIN_BALANCE, 1), null);
});

test('rejects invalid balances and credit amounts', () => {
  for (const value of [-1, 1.5, NaN, Infinity, MAX_COIN_BALANCE + 1]) {
    assert.equal(safeCoinCredit(value, 1), null);
    assert.equal(safeCoinCredit(10, value), null);
  }
});
