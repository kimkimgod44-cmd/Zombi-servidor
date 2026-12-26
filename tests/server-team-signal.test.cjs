'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { sanitizeTeamSignal } = require('../server-team-signal.cjs');

test('team signals accept only the fields required by each event', () => {
  assert.deepEqual(sanitizeTeamSignal('beacon_flare', { x: 1, y: 2, z: 3, user: 'fake', extra: true }, 'RealUser'),
    { type: 'beacon_flare', x: 1, y: 2, z: 3, user: 'RealUser' });
  assert.deepEqual(sanitizeTeamSignal('radar_ping', { x: 1, z: 3, user: 'fake' }, 'RealUser'),
    { type: 'radar_ping', x: 1, z: 3, user: 'RealUser' });
  assert.deepEqual(sanitizeTeamSignal('team_emote', { text: '  Hola  ', from: 'fake' }, 'RealUser'),
    { type: 'team_emote', text: 'Hola', from: 'RealUser' });
  assert.deepEqual(sanitizeTeamSignal('zombie_eliminated', { zType: 'runner_2', from: 'fake' }, 'RealUser'),
    { type: 'zombie_eliminated', zType: 'runner_2', from: 'RealUser' });
  assert.deepEqual(sanitizeTeamSignal('vehicle_horn', { user: 'fake', x: 999 }, 'RealUser'),
    { type: 'vehicle_horn', user: 'RealUser' });
});

test('team signal positions and text are bounded', () => {
  assert.equal(sanitizeTeamSignal('beacon_flare', { x: Infinity, y: 0, z: 0 }, 'User'), null);
  assert.equal(sanitizeTeamSignal('radar_ping', { x: 100001, z: 0 }, 'User'), null);
  assert.equal(sanitizeTeamSignal('team_emote', { text: '  ' }, 'User'), null);
  assert.deepEqual(sanitizeTeamSignal('zombie_eliminated', { zType: '<script>' }, 'User'), { type: 'zombie_eliminated', zType: 'script', from: 'User' });
  assert.equal(sanitizeTeamSignal('not-an-event', {}, 'User'), null);
  assert.equal(sanitizeTeamSignal('team_emote', { text: 'ok' }, ''), null);
});

test('team signal text strips control characters and caps length', () => {
  const result = sanitizeTeamSignal('team_emote', { text: 'a\nb'.repeat(30) }, 'User');
  assert.equal(result.text.length, 48);
  assert.equal(result.text.includes('\n'), false);
  const plain = sanitizeTeamSignal('team_emote', { text: '<img>& alerta' }, 'User');
  assert.equal(plain.text, 'img alerta');
});
