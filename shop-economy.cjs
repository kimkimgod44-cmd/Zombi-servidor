'use strict';

const MAX_COIN_BALANCE = 2_147_483_647;

function safeCoinCredit(current, amount) {
  if (!Number.isSafeInteger(current) || current < 0 || current > MAX_COIN_BALANCE) return null;
  if (!Number.isSafeInteger(amount) || amount < 0) return null;
  const next = current + amount;
  return Number.isSafeInteger(next) && next <= MAX_COIN_BALANCE ? next : null;
}

function getShopPrice(prices, itemId) {
  if (!prices || typeof prices !== 'object' ||
      !Object.prototype.hasOwnProperty.call(prices, String(itemId))) return null;
  const price = prices[String(itemId)];
  return Number.isSafeInteger(price) && price > 0 ? price : null;
}

module.exports = { MAX_COIN_BALANCE, safeCoinCredit, getShopPrice };
