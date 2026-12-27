'use strict';

function validateFriendResponse(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'Solicitud no válida.' };
  }
  const from = typeof input.from === 'string' ? input.from.trim() : '';
  if (!from || from.length > 40) return { ok: false, error: 'Jugador no válido.' };
  if (typeof input.accept !== 'boolean') return { ok: false, error: 'La respuesta debe ser verdadera o falsa.' };
  return { ok: true, from, accept: input.accept };
}

module.exports = { validateFriendResponse };
