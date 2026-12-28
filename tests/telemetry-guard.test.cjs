'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { validateTelemetryEvent } = require('../telemetry-guard.cjs');

test('accepts only allowlisted aggregate telemetry events', () => {
  assert.deepEqual(validateTelemetryEvent({ event: 'first_match_started' }), {
    ok: true,
    data: { event: 'first_match_started' }
  });
  assert.deepEqual(validateTelemetryEvent({ event: 'game_load_error', category: 'resource', durationMs: 1250 }), {
    ok: true,
    data: { event: 'game_load_error', category: 'resource', durationMs: 1250 }
  });
});

test('rejects arbitrary event names, categories and invalid durations', () => {
  for (const input of [
    { event: 'unknown' },
    { event: 'game_load_error', category: 'account' },
    { event: 'save_failure', category: 'runtime' },
    { event: 'match_abandoned', durationMs: -1 },
    { event: 'first_match_started', durationMs: 86_400_001 },
    null,
    []
  ]) assert.equal(validateTelemetryEvent(input).ok, false);
});
