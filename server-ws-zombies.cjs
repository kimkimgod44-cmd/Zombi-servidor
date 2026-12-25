'use strict';

const MAX_ZOMBIES = 40;
const MAX_ID_LENGTH = 80;
const MAX_COORD = 100000;
const MAX_HEALTH = 1000;
const ALLOWED_TYPES = new Set([0, 1, 2, 3, 4]);

function sanitizeZombieSnapshot(input) {
  if (!Array.isArray(input)) return null;
  const clean = [];
  const ids = new Set();
  for (const row of input.slice(0, MAX_ZOMBIES)) {
    if (!Array.isArray(row) || row.length < 8) return null;
    const [type, distance, x, y, z, yaw, rawId, health] = row;
    if (!Number.isInteger(type) || !ALLOWED_TYPES.has(type)) return null;
    if (![distance, x, y, z, yaw, health].every(Number.isFinite)) return null;
    if (Math.abs(x) > MAX_COORD || Math.abs(y) > MAX_COORD || Math.abs(z) > MAX_COORD ||
        Math.abs(yaw) > Math.PI * 100 || distance < 0 || distance > MAX_COORD ||
        health < 0 || health > MAX_HEALTH) return null;
    if (typeof rawId !== 'string' || !rawId || rawId.length > MAX_ID_LENGTH || ids.has(rawId)) return null;
    ids.add(rawId);
    clean.push([type, distance, x, y, z, yaw, rawId, health]);
  }
  return clean;
}

function acceptHostZombieSnapshot(room, senderId, input, now = Date.now()) {
  if (!room || !senderId || room.host !== senderId || room.started !== true) return null;
  if (Number.isFinite(room.zombieUpdatedAt) && now - room.zombieUpdatedAt < 100) return null;
  const zombies = sanitizeZombieSnapshot(input);
  if (!zombies) return null;
  room.zombies = zombies;
  room.zombieUpdatedAt = now;
  room.zombieSeq = Number.isSafeInteger(room.zombieSeq) ? room.zombieSeq + 1 : 1;
  return { seq: room.zombieSeq, zombies };
}

module.exports = { sanitizeZombieSnapshot, acceptHostZombieSnapshot };
