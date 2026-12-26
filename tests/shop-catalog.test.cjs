'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SHOP_CATALOG, SHOP_PRICES, SHOP_BANNERS, getPublicShopCatalog } = require('../shop-catalog.cjs');

test('shop catalog has unique safe IDs and positive integer prices', () => {
  const ids = SHOP_CATALOG.map((item) => item.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const item of SHOP_CATALOG) {
    assert.match(item.id, /^[a-z0-9_]{1,40}$/);
    assert.ok(Number.isSafeInteger(item.price) && item.price > 0);
    assert.ok(['banner', 'gear'].includes(item.category));
  }
});

test('server prices and equipable banner IDs derive from the same catalog', () => {
  assert.deepEqual(Object.keys(SHOP_PRICES).sort(), SHOP_CATALOG.map((item) => item.id).sort());
  assert.ok(SHOP_BANNERS.has('default'));
  assert.deepEqual([...SHOP_BANNERS].sort(), ['crimson', 'default', 'gold', 'ice', 'neon', 'toxic', 'void'].sort());
  assert.equal(SHOP_BANNERS.has('nv'), false);
  assert.equal(SHOP_BANNERS.has('sup'), false);
  assert.equal(SHOP_PRICES.nv, 350);
  assert.equal(SHOP_PRICES.sup, 250);
  assert.deepEqual(SHOP_CATALOG.filter((item) => item.category === 'gear').map((item) => item.id).sort(), ['nv', 'sup']);
});

test('public catalog returns presentation fields without exposing mutable internals', () => {
  const publicItems = getPublicShopCatalog();
  assert.equal(publicItems.length, SHOP_CATALOG.length);
  assert.equal(publicItems.find((item) => item.id === 'gold').price, 350);
  publicItems[0].price = 1;
  assert.equal(SHOP_PRICES.neon, 200);
});
