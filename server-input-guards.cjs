const LIMITS = Object.freeze({ kills: 1_000_000_000, wave_reached: 1_000_000, survived_time: 1_000_000_000 });

function validateLeaderboardSubmission(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: 'Datos de ranking no válidos.' };
  const values = {};
  for (const [key, fallback] of [['kills', 0], ['wave_reached', 1], ['survived_time', 0]]) {
    const raw = input[key] === undefined || input[key] === null || input[key] === '' ? fallback : input[key];
    const value = typeof raw === 'number' ? raw : (typeof raw === 'string' && raw.trim() ? Number(raw) : NaN);
    if (!Number.isSafeInteger(value) || value < 0 || value > LIMITS[key] || (key === 'wave_reached' && value < 1)) {
      return { ok: false, error: 'Las estadísticas del ranking contienen valores no válidos.' };
    }
    values[key] = value;
  }
  return { ok: true, values };
}

function validateCloudSave(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: 'El guardado debe ser un objeto válido.' };
  const slot = input.slot === undefined || input.slot === null || input.slot === '' ? 'slot_1' : input.slot;
  if (typeof slot !== 'string' || slot.length > 50 || !/^[a-zA-Z0-9_-]+$/.test(slot)) return { ok: false, error: 'El espacio de guardado no es válido.' };
  if (['stats-ledger', 'match-ledger'].includes(slot.toLowerCase())) {
    return { ok: false, error: 'Ese espacio está reservado para la sincronización protegida de estadísticas.' };
  }
  if (!input.saveData || typeof input.saveData !== 'object' || Array.isArray(input.saveData)) return { ok: false, error: 'Faltan datos de guardado válidos.' };
  let serialized;
  try { serialized = JSON.stringify(input.saveData); } catch (e) { return { ok: false, error: 'El guardado no se puede procesar.' }; }
  if (serialized.length > 1_000_000) return { ok: false, error: 'El guardado supera el tamaño permitido.' };
  const save = input.saveData;
  // Keep the database slot and the embedded save identity aligned. Older
  // payloads without an embedded id remain accepted for compatibility.
  if (save.id !== undefined && save.id !== slot) {
    return { ok: false, error: 'El identificador de la partida no coincide con su espacio de guardado.' };
  }
  const wave = save.horde?.wave;
  const kills = save.stats?.kills;
  const playTime = save.playTime;
  const distance = save.stats?.distance;
  const validCounter = (value, max) => value === undefined || value === null ||
    (Number.isSafeInteger(Number(value)) && Number(value) >= 0 && Number(value) <= max);
  const validDistance = (value) => value === undefined || value === null ||
    (Number.isFinite(Number(value)) && Number(value) >= 0 && Number(value) <= 1_000_000_000_000);
  if (!validCounter(wave, 1_000_000) || !validCounter(kills, 1_000_000_000) ||
      !validCounter(playTime, 1_000_000_000) || !validDistance(distance)) {
    return { ok: false, error: 'El progreso del guardado contiene valores no válidos.' };
  }

  // Inventory shape guard: saves remain backward compatible when older versions
  // omit inventory, but malformed or oversized slot arrays are rejected.
  if (save.inventory !== undefined) {
    if (!Array.isArray(save.inventory) || save.inventory.length > 24) {
      return { ok: false, error: 'El inventario del guardado no tiene un formato válido.' };
    }
    for (const slotEntry of save.inventory) {
      if (slotEntry === null) continue;
      if (!slotEntry || typeof slotEntry !== 'object' || Array.isArray(slotEntry) ||
          typeof slotEntry.id !== 'string' || !/^[a-zA-Z0-9_]{1,40}$/.test(slotEntry.id) ||
          !Number.isSafeInteger(slotEntry.qty) || slotEntry.qty < 1 || slotEntry.qty > 1000) {
        return { ok: false, error: 'El inventario contiene una casilla no válida.' };
      }
    }
  }
  return { ok: true, slot, serialized };
}

module.exports = { validateLeaderboardSubmission, validateCloudSave };
