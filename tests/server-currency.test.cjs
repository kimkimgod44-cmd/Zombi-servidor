'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MAX_CURRENCY_SPEND, validateCurrencySpend } = require('../server-currency.cjs');

test('accepts only positive safe integer spending amounts', () => {
  assert.deepEqual(validateCurrencySpend({ amount: 25 }), { ok: true, amount: 25 });
  assert.deepEqual(validateCurrencySpend({ amount: '25' }), { ok: true, amount: 25 });
  assert.deepEqual(validateCurrencySpend(MAX_CURRENCY_SPEND), { ok: true, amount: MAX_CURRENCY_SPEND });
});

test('rejects zero, negative, fractional, unsafe and missing spending amounts', () => {
  for (const value of [0, -1, 1.5, NaN, Infinity, MAX_CURRENCY_SPEND + 1, '', null, 'no']) {
    assert.equal(validateCurrencySpend(value).ok, false);
  }
});
