'use strict';

const DOWNED_TTL_MS = 30_000;
const MAX_COORD = 100_000;

function markPlayerDowned(player, input, now = Date.now()) {
  if (!player || !input || typeof input !== 'object') return false;
  const x = input.x, z = input.z;
  if (typeof x !== 'number' || typeof z !== 'number' ||
      !Number.isFinite(x) || !Number.isFinite(z) ||
      Math.abs(x) > MAX_COORD || Math.abs(z) > MAX_COORD) return false;
  player.downedAt = now;
  player.downedX = x;
  player.downedZ = z;
  return true;
}

function clearPlayerDowned(player) {
  if (!player) return false;
  player.downedAt = null;
  player.downedX = null;
  player.downedZ = null;
  return true;
}

function canRevivePlayer(sender, target, now = Date.now(), reach = 3.4) {
  if (!sender || !target || sender === target) return false;
  if (sender.disconnectedAt || target.disconnectedAt) return false;
  if (!Number.isFinite(target.downedAt) || now < target.downedAt ||
      now - target.downedAt > DOWNED_TTL_MS) return false;
  if (Number.isFinite(sender.downedAt) && now - sender.downedAt <= DOWNED_TTL_MS) return false;
  const sx = Number(sender.x), sz = Number(sender.z);
  const tx = Number(target.downedX), tz = Number(target.downedZ);
  if (![sx, sz, tx, tz].every(Number.isFinite)) return false;
  return Math.hypot(sx - tx, sz - tz) <= reach;
}

module.exports = { DOWNED_TTL_MS, markPlayerDowned, clearPlayerDowned, canRevivePlayer };
