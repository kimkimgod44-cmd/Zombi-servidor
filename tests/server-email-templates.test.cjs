'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { verificationEmail, accountRestrictionEmail, restrictionLoginMessage } = require('../server-email-templates.cjs');

test('verification email is Spanish, escaped and has text fallback', () => {
  const mail = verificationEmail({ username: '<Yuki>', link: 'https://example.test/verify?token=abc' });
  assert.match(mail.subject, /Verifica tu cuenta/);
  assert.match(mail.html, /lang="es"/);
  assert.match(mail.html, /&lt;Yuki&gt;/);
  assert.doesNotMatch(mail.html, /<Yuki>/);
  assert.match(mail.html, /VERIFICAR MI CUENTA/);
  assert.match(mail.text, /caduca en 24 horas/);
  assert.match(mail.text, /https:\/\/example\.test\/verify/);
});

test('ban email includes the long explanation and appeal path', () => {
  const mail = accountRestrictionEmail({ username: 'Jugador', kind: 'ban', reason: 'Uso de trampas' });
  assert.match(mail.subject, /baneada/);
  assert.match(mail.html, /Motivo registrado: Uso de trampas/);
  assert.match(mail.text, /baneo es permanente/);
  assert.match(mail.text, /cuentas alternas/);
  assert.match(mail.text, /yuki93@muse\.ai/);
});

test('suspension email and login message include end date', () => {
  const until = '2027-01-05T18:00:00.000Z';
  const mail = accountRestrictionEmail({ username: 'Jugador', kind: 'suspend', until });
  assert.match(mail.text, /suspendida temporalmente/);
  assert.match(mail.text, /5 de enero de 2027/);
  assert.match(restrictionLoginMessage({ suspended_until: until }, Date.parse('2026-12-30T00:00:00Z')), /suspendida temporalmente/);
  assert.equal(restrictionLoginMessage({ suspended_until: until }, Date.parse('2027-02-01T00:00:00Z')), '');
  assert.match(restrictionLoginMessage({ banned: true }), /fue baneada/);
});
