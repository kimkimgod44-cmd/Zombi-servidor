'use strict';

const ACHIEVEMENT_ID_RE = /^[a-z0-9_-]{1,40}$/;

function sanitizePublicAchievements(payload, username, now = Date.now()) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
      typeof username !== 'string' || !username.trim() ||
      !Number.isFinite(now) || now < 0) return null;
  const unlocked = Array.isArray(payload.unlocked)
    ? [...new Set(payload.unlocked.filter((id) => typeof id === 'string' && ACHIEVEMENT_ID_RE.test(id)))].slice(0, 50)
    : [];
  const rawBest = Number(payload.best);
  const best = Number.isFinite(rawBest) ? Math.max(0, Math.min(25, Math.floor(rawBest))) : 0;
  return {
    nick: username.trim().slice(0, 40),
    unlocked,
    total: unlocked.length,
    best,
    updatedAt: now,
    reportedByClient: true
  };
}

module.exports = { ACHIEVEMENT_ID_RE, sanitizePublicAchievements };
