'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { sanitizePublicAchievements } = require('../server-achievements.cjs');

test('achievement summary uses authenticated username and sanitized unique IDs', () => {
  const result = sanitizePublicAchievements({
    nick: 'Impersonated',
    unlocked: ['streak3', 'bad id', '<script>', 'streak3', 'a01'],
    total: 999,
    best: 999,
    updatedAt: 0
  }, 'VerifiedUser', 5000);
  assert.deepEqual(result, {
    nick: 'VerifiedUser',
    unlocked: ['streak3', 'a01'],
    total: 2,
    best: 25,
    updatedAt: 5000,
    reportedByClient: true
  });
});

test('achievement summary rejects invalid payloads and bounds best streak', () => {
  assert.equal(sanitizePublicAchievements(null, 'User', 1), null);
  assert.equal(sanitizePublicAchievements([], 'User', 1), null);
  assert.equal(sanitizePublicAchievements({}, '', 1), null);
  assert.equal(sanitizePublicAchievements({ unlocked: ['streak5'], best: -5 }, 'User', 1).best, 0);
});
