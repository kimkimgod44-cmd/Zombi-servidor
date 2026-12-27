'use strict';

const DUO_INVITE_TTL_MS = 60_000;
const MAX_PENDING_DUO_INVITES = 5000;

function duoInviteKey(roomCode, fromId, toId) {
  return `${String(roomCode)}:${Number(fromId)}:${Number(toId)}`;
}

function addPendingDuoInvite(store, { roomCode, fromId, toId, now = Date.now() } = {}) {
  if (!(store instanceof Map) || typeof roomCode !== 'string' || !roomCode ||
      !Number.isSafeInteger(fromId) || fromId <= 0 ||
      !Number.isSafeInteger(toId) || toId <= 0 || fromId === toId ||
      !Number.isFinite(now) || now < 0) return false;

  for (const [key, invite] of store) {
    if (!invite || now - invite.createdAt > DUO_INVITE_TTL_MS || now < invite.createdAt) store.delete(key);
  }
  if (store.size >= MAX_PENDING_DUO_INVITES) {
    const oldest = store.keys().next().value;
    if (oldest !== undefined) store.delete(oldest);
  }
  store.set(duoInviteKey(roomCode, fromId, toId), { roomCode, fromId, toId, createdAt: now });
  return true;
}

function consumePendingDuoInvite(store, { roomCode, fromId, toId, now = Date.now() } = {}) {
  if (!(store instanceof Map) || typeof roomCode !== 'string' || !roomCode ||
      !Number.isSafeInteger(fromId) || fromId <= 0 ||
      !Number.isSafeInteger(toId) || toId <= 0 ||
      !Number.isFinite(now) || now < 0) return false;
  const key = duoInviteKey(roomCode, fromId, toId);
  const invite = store.get(key);
  if (!invite) return false;
  store.delete(key);
  return invite.roomCode === roomCode && invite.fromId === fromId && invite.toId === toId &&
    now >= invite.createdAt && now - invite.createdAt <= DUO_INVITE_TTL_MS;
}

module.exports = { DUO_INVITE_TTL_MS, addPendingDuoInvite, consumePendingDuoInvite };
