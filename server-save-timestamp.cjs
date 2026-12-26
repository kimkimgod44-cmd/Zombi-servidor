'use strict';

function normalizeSaveTimestamp(save, now = Date.now()) {
  if (!save || typeof save !== 'object' || Array.isArray(save) ||
      !Number.isFinite(now) || now < 0) {
    return { ok: false, error: 'Los datos de la partida no son válidos.' };
  }
  const parsed = Date.parse(save.updatedAt);
  if (!Number.isFinite(parsed)) {
    return { ok: false, error: 'La partida no contiene una fecha de actualización válida.' };
  }
  // El reloj del dispositivo nunca puede adelantar el reloj del servidor y bloquear guardados futuros.
  const canonicalTime = new Date(Math.min(parsed, now)).toISOString();
  const normalized = { ...save, updatedAt: canonicalTime };
  return {
    ok: true,
    updatedAt: canonicalTime,
    serialized: JSON.stringify(normalized)
  };
}

module.exports = { normalizeSaveTimestamp };
