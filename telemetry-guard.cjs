'use strict';

const EVENT_CATEGORIES = Object.freeze({
  game_load_error: new Set(['runtime', 'resource', 'promise']),
  save_failure: new Set(['offline', 'server']),
  first_match_started: new Set([]),
  match_abandoned: new Set(['manual'])
});

function validateTelemetryEvent(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'Evento de diagnóstico no válido.' };
  }
  const event = String(input.event || '');
  const categories = EVENT_CATEGORIES[event];
  if (!categories) return { ok: false, error: 'Tipo de evento no permitido.' };
  const data = { event };
  if (input.durationMs !== undefined) {
    const durationMs = Number(input.durationMs);
    if (!Number.isFinite(durationMs) || durationMs < 0 || durationMs > 86_400_000) {
      return { ok: false, error: 'Duración no válida.' };
    }
    data.durationMs = Math.round(durationMs);
  }
  if (input.category !== undefined) {
    const category = String(input.category);
    if (!categories.has(category)) return { ok: false, error: 'Categoría no permitida.' };
    data.category = category;
  }
  return { ok: true, data };
}

module.exports = { validateTelemetryEvent };
