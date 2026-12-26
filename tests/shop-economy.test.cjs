'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MAX_COIN_BALANCE, safeCoinCredit, getShopPrice } = require('../shop-economy.cjs');

test('credits coins without exceeding PostgreSQL INTEGER maximum', () => {
  assert.equal(safeCoinCredit(350, 100), 450);
  assert.equal(safeCoinCredit(MAX_COIN_BALANCE - 100, 100), MAX_COIN_BALANCE);
});

test('rejects credits that overflow the supported balance', () => {
  assert.equal(safeCoinCredit(MAX_COIN_BALANCE - 99, 100), null);
  assert.equal(safeCoinCredit(MAX_COIN_BALANCE, 1), null);
});

test('rejects negative, fractional, unsafe and non-finite balances', () => {
  for (const value of [-1, 1.5, NaN, Infinity, MAX_COIN_BALANCE + 1]) {
    assert.equal(safeCoinCredit(value, 1), null);
    assert.equal(safeCoinCredit(10, value), null);
  }
});

test('shop price lookup rejects inherited object properties', () => {
  const prices = { neon: 200 };
  assert.equal(getShopPrice(prices, 'neon'), 200);
  assert.equal(getShopPrice(prices, 'constructor'), null);
  assert.equal(getShopPrice(prices, 'toString'), null);
  assert.equal(getShopPrice(prices, '__proto__'), null);
  assert.equal(getShopPrice(prices, 'missing'), null);
});
