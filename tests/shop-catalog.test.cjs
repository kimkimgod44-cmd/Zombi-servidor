'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SHOP_CATALOG, SHOP_PRICES, SHOP_BANNERS, getPublicShopCatalog } = require('../shop-catalog.cjs');

test('catalog has unique IDs, positive prices and supported categories', () => {
  const ids = SHOP_CATALOG.map((item) => item.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const item of SHOP_CATALOG) {
    assert.match(item.id, /^(wpn:)?[\p{L}0-9_]{1,40}$/u);
    assert.ok(Number.isSafeInteger(item.price) && item.price > 0);
    assert.ok(['banner', 'gear', 'weapon'].includes(item.category));
  }
});

test('server prices and equipable banners derive from the same catalog', () => {
  assert.deepEqual(Object.keys(SHOP_PRICES).sort(), SHOP_CATALOG.map((item) => item.id).sort());
  assert.ok(SHOP_BANNERS.has('default'));
  const expectedBanners = ['default', ...SHOP_CATALOG.filter((item) => item.category === 'banner').map((item) => item.id)];
  assert.deepEqual([...SHOP_BANNERS].sort(), expectedBanners.sort());
  assert.ok(['bnr01', 'bnr14', 'pin01', 'pin15'].every((id) => SHOP_BANNERS.has(id)));
  assert.equal(SHOP_BANNERS.has('nv'), false);
  assert.equal(SHOP_BANNERS.has('sup'), false);
  assert.equal(SHOP_PRICES.nv, 350);
  assert.equal(SHOP_PRICES.sup, 250);
});

test('public catalog is a safe presentation copy', () => {
  const items = getPublicShopCatalog();
  assert.equal(items.length, SHOP_CATALOG.length);
  assert.equal(items.find((item) => item.id === 'sup').price, 250);
  const sup = items.find((item) => item.id === 'sup');
  sup.price = 1;
  assert.equal(SHOP_PRICES.sup, 250);
});
