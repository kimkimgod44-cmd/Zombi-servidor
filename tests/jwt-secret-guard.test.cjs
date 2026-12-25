const test = require('node:test');
const assert = require('node:assert/strict');
const { requireJwtSecret } = require('../jwt-secret-guard.cjs');

test('acepta una clave configurada de al menos 32 caracteres', () => {
  const secret = 'a'.repeat(32);
  assert.equal(requireJwtSecret(secret), secret);
});

test('rechaza clave ausente, vacía o demasiado corta', () => {
  for (const value of [undefined, null, '', 'short', ' '.repeat(40)]) {
    assert.throws(() => requireJwtSecret(value), /JWT_SECRET/);
  }
});

test('no sustituye una clave ausente por una clave predeterminada', () => {
  assert.throws(() => requireJwtSecret(process.env.MISSING_TEST_JWT_SECRET), /JWT_SECRET/);
});
