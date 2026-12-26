'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeSaveTimestamp } = require('../server-save-timestamp.cjs');

test('preserves valid timestamps that are not in the future', () => {
  const result = normalizeSaveTimestamp({ updatedAt: '2026-12-26T10:00:00.000Z', value: 1 }, Date.parse('2026-12-26T11:00:00.000Z'));
  assert.equal(result.ok, true);
  assert.equal(JSON.parse(result.serialized).updatedAt, '2026-12-26T10:00:00.000Z');
});

test('clamps future client timestamps to server time before serialization', () => {
  const now = Date.parse('2026-12-26T11:00:00.000Z');
  const result = normalizeSaveTimestamp({ updatedAt: '2099-01-01T00:00:00.000Z', value: 1 }, now);
  assert.equal(result.ok, true);
  assert.equal(result.updatedAt, '2026-12-26T11:00:00.000Z');
  assert.equal(JSON.parse(result.serialized).updatedAt, result.updatedAt);
});

test('rejects missing or invalid timestamps', () => {
  assert.equal(normalizeSaveTimestamp({ value: 1 }, 1000).ok, false);
  assert.equal(normalizeSaveTimestamp({ updatedAt: 'not-a-date' }, 1000).ok, false);
  assert.equal(normalizeSaveTimestamp(null, 1000).ok, false);
});
