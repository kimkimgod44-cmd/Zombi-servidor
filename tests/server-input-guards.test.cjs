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
test('validates save progress metrics used by the conflict guard', () => {
  const valid = { saveData: { updatedAt: '2026-12-25T00:00:00Z', horde: { wave: 4 }, stats: { kills: 20, distance: 12.5 }, playTime: 900 } };
  assert.equal(validateCloudSave(valid).ok, true);
  for (const saveData of [
    { horde: { wave: -1 } },
    { horde: { wave: 1.5 } },
    { stats: { kills: -2 } },
    { playTime: 'NaN' },
    { stats: { distance: Infinity } }
  ]) assert.equal(validateCloudSave({ saveData }).ok, false);
});

test('rejects direct cloud writes to the protected statistics ledger slot', () => {
  for (const slot of ['stats-ledger', 'STATS-LEDGER', 'match-ledger']) {
    assert.equal(validateCloudSave({ slot, saveData: { stats: { kills: 1 } } }).ok, false);
  }
});

test('accepts bounded inventory slots and legacy saves without inventory', () => {
  assert.equal(validateCloudSave({ saveData: { inventory: [null, { id: 'ammo_pistol', qty: 8 }] } }).ok, true);
  assert.equal(validateCloudSave({ saveData: { stats: { kills: 2 } } }).ok, true);
});

test('rejects malformed, oversized, and invalid-quantity inventory slots', () => {
  const invalid = [
    { inventory: 'not-an-array' },
    { inventory: new Array(25).fill(null) },
    { inventory: [{ id: '../coins', qty: 1 }] },
    { inventory: [{ id: 'ammo_pistol', qty: 0 }] },
    { inventory: [{ id: 'ammo_pistol', qty: 1001 }] },
    { inventory: [{ id: 'ammo_pistol', qty: 1.5 }] }
  ];
  for (const saveData of invalid) assert.equal(validateCloudSave({ saveData }).ok, false);
});

test('keeps the embedded save id aligned with its cloud slot', () => {
  assert.equal(validateCloudSave({ slot: 'auto', saveData: { id: 'auto' } }).ok, true);
  assert.equal(validateCloudSave({ slot: 'auto', saveData: { id: 'slot_2' } }).ok, false);
  assert.equal(validateCloudSave({ slot: 'auto', saveData: { id: 7 } }).ok, false);
  // Legacy payloads without an embedded id remain accepted.
  assert.equal(validateCloudSave({ slot: 'auto', saveData: { stats: { kills: 1 } } }).ok, true);
});
