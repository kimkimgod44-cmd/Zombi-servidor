const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeMatchLedger, mergeMatchLedgers } = require('../server-match-ledger.cjs');

const ledger = (runs = {}, legacy = {}) => ({ version: 1, legacy, runs });

test('merges independent runs from separate devices additively', () => {
  const a = ledger({ A: { runId: 'A', kills: 10, completed: true, deathIds: [] } });
  const b = ledger({ B: { runId: 'B', kills: 5, completed: true, deathIds: ['B:death1'] } });
  const merged = mergeMatchLedgers(a, b);
  assert.equal(merged.runs.A.kills + merged.runs.B.kills, 15);
  assert.equal(Object.values(merged.runs).filter((x) => x.completed).length, 2);
});

test('repeated snapshots for one run are idempotent and preserve high-water values', () => {
  const a = ledger({ A: { runId: 'A', kills: 4, deathIds: ['A:d1'], completed: false } });
  const b = ledger({ A: { runId: 'A', kills: 8, deathIds: ['A:d1', 'A:d2'], completed: true, victory: true } });
  const once = mergeMatchLedgers(a, b);
  const twice = mergeMatchLedgers(once, b);
  assert.deepEqual(twice, once);
  assert.equal(twice.runs.A.kills, 8);
  assert.equal(twice.runs.A.deathIds.length, 2);
  assert.equal(twice.runs.A.completed, true);
});

test('merge is commutative and associative', () => {
  const a = ledger({ A: { runId: 'A', kills: 3, deathIds: ['A:d'] } }, { kills: 10 });
  const b = ledger({ B: { runId: 'B', kills: 4, deathIds: [] } }, { kills: 8 });
  const c = ledger({ C: { runId: 'C', kills: 5, deathIds: [] } }, { kills: 9 });
  assert.deepEqual(mergeMatchLedgers(a, b), mergeMatchLedgers(b, a));
  assert.deepEqual(mergeMatchLedgers(mergeMatchLedgers(a, b), c), mergeMatchLedgers(a, mergeMatchLedgers(b, c)));
});

test('a newer streak event can reset the current victory streak', () => {
  const older = { ...ledger({}, { victoryStreak: 4 }), streakUpdatedAt: 100, streakEventId: 'run-a:victory' };
  const newer = { ...ledger({}, { victoryStreak: 0 }), streakUpdatedAt: 200, streakEventId: 'run-b:death' };
  const merged = mergeMatchLedgers(older, newer);
  assert.equal(merged.legacy.victoryStreak, 0);
  assert.equal(merged.streakEventId, 'run-b:death');
});

test('accepts modern Unix-millisecond timestamps for completed runs', () => {
  const timestamp = 1_800_000_000_000;
  const normalized = normalizeMatchLedger(ledger({
    A: { runId: 'A', completed: true, victory: true, endedAt: timestamp }
  }));
  assert.equal(normalized.runs.A.endedAt, timestamp);
});

test('accepts modern Unix-millisecond timestamps for streak events', () => {
  const timestamp = 1_800_000_000_000;
  const normalized = normalizeMatchLedger({
    ...ledger({}, { victoryStreak: 2 }),
    streakUpdatedAt: timestamp,
    streakEventId: 'run-A:victory'
  });
  assert.equal(normalized.streakUpdatedAt, timestamp);
});

test('rejects unsafe or out-of-range timestamps', () => {
  assert.throws(() => normalizeMatchLedger({
    ...ledger(),
    streakUpdatedAt: Number.MAX_SAFE_INTEGER + 1,
    streakEventId: 'event'
  }));
  assert.throws(() => normalizeMatchLedger(ledger({
    A: { runId: 'A', endedAt: 8_640_000_000_000_001 }
  })));
});

test('enforces the UTF-8 serialized size limit for non-ASCII event IDs', () => {
  const runs = {};
  for (let r = 0; r < 4; r++) {
    const runId = `utf8-${r}`;
    const deathIds = Array.from({ length: 1000 }, (_, i) => `☃${r}-${i}-${'🧟'.repeat(70)}`);
    runs[runId] = { runId, deathIds };
  }
  assert.throws(() => normalizeMatchLedger({ version: 1, legacy: {}, runs }), /tamaño permitido/);
});

test('legacy totals are retained as a non-additive baseline', () => {
  const merged = mergeMatchLedgers(ledger({}, { kills: 20 }), ledger({}, { kills: 18 }));
  assert.equal(merged.legacy.kills, 20);
});

test('rejects mismatched run IDs, invalid counters, and malformed payloads', () => {
  assert.throws(() => normalizeMatchLedger(ledger({ A: { runId: 'B' } })));
  assert.throws(() => normalizeMatchLedger(ledger({ A: { runId: 'A', kills: -1 } })));
  assert.throws(() => normalizeMatchLedger({ version: 2, runs: {} }));
});

test('rejects prototype-sensitive run keys', () => {
  const payload = JSON.parse('{"version":1,"legacy":{},"runs":{"__proto__":{"runId":"__proto__"}}}');
  assert.throws(() => normalizeMatchLedger(payload));
});

test('rejects excessive run counts and excessive death identifiers', () => {
  const runs = {};
  for (let i = 0; i < 5001; i++) { const id = 'r' + i; runs[id] = { runId: id }; }
  assert.throws(() => normalizeMatchLedger(ledger(runs)), /máximo/i);
  assert.throws(() => normalizeMatchLedger(ledger({ A: { runId: 'A', deathIds: Array.from({ length: 1001 }, (_, i) => 'd' + i) } })), /límite/i);
});
