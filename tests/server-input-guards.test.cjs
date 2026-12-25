const test = require('node:test');
const assert = require('node:assert/strict');
const { validateLeaderboardSubmission, validateCloudSave } = require('../server-input-guards.cjs');

test('accepts valid leaderboard counters and applies safe defaults', () => {
  assert.deepEqual(validateLeaderboardSubmission({ kills: 20, survived_time: 90 }), { ok: true, values: { kills: 20, wave_reached: 1, survived_time: 90 } });
});

test('rejects negative, fractional, non-finite and excessive leaderboard counters', () => {
  for (const value of [-1, 1.5, 'NaN', 1_000_000_001]) assert.equal(validateLeaderboardSubmission({ kills: value }).ok, false);
});

test('accepts only safe cloud save slots and object payloads', () => {
  assert.equal(validateCloudSave({ saveData: { stats: { kills: 1 } } }).ok, true);
  assert.equal(validateCloudSave({ slot: '../other', saveData: {} }).ok, false);
  assert.equal(validateCloudSave({ slot: 'x'.repeat(51), saveData: {} }).ok, false);
  assert.equal(validateCloudSave({ saveData: 'not-an-object' }).ok, false);
});

test('rejects cloud saves that exceed the size limit', () => {
  assert.equal(validateCloudSave({ saveData: { data: 'x'.repeat(1_000_001) } }).ok, false);
});
