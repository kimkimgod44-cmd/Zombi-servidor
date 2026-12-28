const COUNTERS = Object.freeze(['kills', 'days', 'timeSeconds', 'distance']);
const LEGACY_COUNTERS = Object.freeze([
  'kills', 'days', 'timeTotal', 'distance', 'deaths', 'matches',
  'victories', 'bestKills', 'maxDays', 'maxTime', 'bestStreak', 'victoryStreak'
]);
const MAX_RUNS = 5000;
const MAX_DEATH_IDS = 1000;
const MAX_COUNTER = 1_000_000_000_000;
const MAX_SERIALIZED = 900_000;

function validCount(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= MAX_COUNTER;
}

// Las marcas de tiempo son milisegundos Unix y no comparten el límite de los contadores.
function validTimestamp(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000;
}

function normalizeLegacy(input) {
  if (input !== undefined && (!input || typeof input !== 'object' || Array.isArray(input))) {
    throw new TypeError('El bloque de estadísticas antiguas no es válido.');
  }
  const source = input || {};
  const out = {};
  for (const key of LEGACY_COUNTERS) {
    const value = source[key] === undefined ? 0 : source[key];
    if (!validCount(value)) throw new TypeError('Una estadística antigua no es válida.');
    out[key] = value;
  }
  return out;
}

function normalizeRun(id, input) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id) || ['__proto__', 'constructor', 'prototype'].includes(id) || !input || typeof input !== 'object' || Array.isArray(input) || input.runId !== id) {
    throw new TypeError('El identificador de partida no es válido.');
  }
  if (input.deathIds !== undefined && !Array.isArray(input.deathIds)) {
    throw new TypeError('Los identificadores de muerte deben ser una lista.');
  }
  const rawDeaths = input.deathIds || [];
  if (rawDeaths.length > MAX_DEATH_IDS || rawDeaths.some((x) => typeof x !== 'string' || !x.length || x.length > 160)) {
    throw new RangeError('La lista de muertes supera el límite o contiene datos no válidos.');
  }
  const run = { runId: id, deathIds: [...new Set(rawDeaths)].sort() };
  for (const key of COUNTERS) {
    const value = input[key] === undefined ? 0 : input[key];
    if (!validCount(value)) throw new TypeError('Un contador de partida no es válido.');
    run[key] = value;
  }
  if (input.endedAt !== undefined && !validTimestamp(input.endedAt)) throw new TypeError('La fecha de partida no es válida.');
  if (input.completed !== undefined && typeof input.completed !== 'boolean') throw new TypeError('El estado de partida no es válido.');
  if (input.victory !== undefined && typeof input.victory !== 'boolean') throw new TypeError('El resultado de victoria no es válido.');
  run.completed = input.completed === true || input.victory === true;
  run.victory = input.victory === true;
  run.endedAt = input.endedAt || 0;
  return run;
}

function normalizeMatchLedger(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || input.version !== 1 ||
      !input.runs || typeof input.runs !== 'object' || Array.isArray(input.runs)) {
    throw new TypeError('El registro de partidas no tiene un formato compatible.');
  }
  const ids = Object.keys(input.runs);
  if (ids.length > MAX_RUNS) throw new RangeError('El registro supera el máximo de partidas.');
  const runs = {};
  for (const id of ids.sort()) runs[id] = normalizeRun(id, input.runs[id]);
  const streakUpdatedAt = input.streakUpdatedAt === undefined ? 0 : input.streakUpdatedAt;
  const streakEventId = input.streakEventId === undefined ? '' : input.streakEventId;
  if (!validTimestamp(streakUpdatedAt) || typeof streakEventId !== 'string' || streakEventId.length > 160) {
    throw new TypeError('El evento de racha no es válido.');
  }
  const normalized = { version: 1, legacy: normalizeLegacy(input.legacy), streakUpdatedAt, streakEventId, runs };
  if (Buffer.byteLength(JSON.stringify(normalized), 'utf8') > MAX_SERIALIZED) {
    throw new RangeError('El registro de partidas supera el tamaño permitido.');
  }
  return normalized;
}

function mergeMatchLedgers(left, right) {
  const a = normalizeMatchLedger(left);
  const b = normalizeMatchLedger(right);
  const legacy = {};
  for (const key of LEGACY_COUNTERS) {
    if (key !== 'victoryStreak') legacy[key] = Math.max(a.legacy[key], b.legacy[key]);
  }
  const aWinsStreak = a.streakUpdatedAt > b.streakUpdatedAt ||
    (a.streakUpdatedAt === b.streakUpdatedAt && a.streakEventId > b.streakEventId);
  const sameStreakEvent = a.streakUpdatedAt === b.streakUpdatedAt && a.streakEventId === b.streakEventId;
  legacy.victoryStreak = sameStreakEvent
    ? Math.max(a.legacy.victoryStreak, b.legacy.victoryStreak)
    : (aWinsStreak ? a.legacy.victoryStreak : b.legacy.victoryStreak);
  const streakUpdatedAt = Math.max(a.streakUpdatedAt, b.streakUpdatedAt);
  const streakEventId = aWinsStreak || sameStreakEvent ? a.streakEventId : b.streakEventId;
  const ids = [...new Set([...Object.keys(a.runs), ...Object.keys(b.runs)])].sort();
  if (ids.length > MAX_RUNS) throw new RangeError('La combinación supera el máximo de partidas.');
  const runs = {};
  for (const id of ids) {
    const x = a.runs[id];
    const y = b.runs[id];
    if (!x || !y) {
      runs[id] = x || y;
      continue;
    }
    const deathIds = [...new Set([...x.deathIds, ...y.deathIds])].sort();
    if (deathIds.length > MAX_DEATH_IDS) throw new RangeError('La combinación supera el máximo de muertes por partida.');
    runs[id] = {
      runId: id, deathIds,
      kills: Math.max(x.kills, y.kills),
      days: Math.max(x.days, y.days),
      timeSeconds: Math.max(x.timeSeconds, y.timeSeconds),
      distance: Math.max(x.distance, y.distance),
      completed: x.completed || y.completed,
      victory: x.victory || y.victory,
      endedAt: Math.max(x.endedAt, y.endedAt)
    };
  }
  const merged = { version: 1, legacy, streakUpdatedAt, streakEventId, runs };
  if (Buffer.byteLength(JSON.stringify(merged), 'utf8') > MAX_SERIALIZED) {
    throw new RangeError('El registro combinado supera el tamaño permitido.');
  }
  return merged;
}

function aggregateMatchLedger(ledger) {
  const safe = normalizeMatchLedger(ledger);
  const stats = { ...safe.legacy };
  for (const run of Object.values(safe.runs)) {
    stats.kills += run.kills;
    stats.days += run.days;
    stats.timeTotal += run.timeSeconds;
    stats.distance += run.distance;
    stats.deaths += run.deathIds.length;
    if (run.completed) stats.matches += 1;
    if (run.victory) stats.victories += 1;
    stats.bestKills = Math.max(stats.bestKills, run.kills);
    stats.maxDays = Math.max(stats.maxDays, run.days);
    stats.maxTime = Math.max(stats.maxTime, run.timeSeconds);
  }
  return stats;
}

module.exports = { normalizeMatchLedger, mergeMatchLedgers, aggregateMatchLedger };
