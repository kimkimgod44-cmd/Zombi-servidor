'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { validateTelemetryEvent } = require('../telemetry-guard.cjs');

test('accepts only allowlisted privacy-safe telemetry fields', () => {
  const result = validateTelemetryEvent({
    event: 'save_failure', category: 'offline', durationMs: 1500,
    username: 'must-not-be-forwarded', playerId: 'must-not-be-forwarded'
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.data, { event: 'save_failure', category: 'offline', durationMs: 1500 });
});

test('rejects unknown events, categories and invalid durations', () => {
  assert.equal(validateTelemetryEvent({ event: 'location' }).ok, false);
  assert.equal(validateTelemetryEvent({ event: 'save_failure', category: 'runtime' }).ok, false);
  assert.equal(validateTelemetryEvent({ event: 'first_match_started', durationMs: -1 }).ok, false);
  assert.equal(validateTelemetryEvent({ event: 'first_match_started', durationMs: 86_400_001 }).ok, false);
});
