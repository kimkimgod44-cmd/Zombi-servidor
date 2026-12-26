'use strict';

const MAX_CURRENCY_SPEND = 2_147_483_647;

function validateCurrencySpend(input) {
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input.amount : input;
  const amount = typeof raw === 'number' ? raw : (typeof raw === 'string' && raw.trim() ? Number(raw) : NaN);
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount > MAX_CURRENCY_SPEND) {
    return { ok: false, error: 'Cantidad no válida.' };
  }
  return { ok: true, amount };
}

module.exports = { MAX_CURRENCY_SPEND, validateCurrencySpend };
