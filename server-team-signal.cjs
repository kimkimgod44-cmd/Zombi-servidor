'use strict';

const POSITION_LIMIT = 100000;
const cleanText = (value, max) => typeof value === 'string'
  ? value.replace(/[\u0000-\u001f\u007f<>&]/g, '').trim().slice(0, max)
  : '';

function finitePosition(value) {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= POSITION_LIMIT;
}

function sanitizeTeamSignal(type, message, username) {
  if (!message || typeof message !== 'object' || Array.isArray(message) ||
      typeof username !== 'string' || !username.trim()) return null;
  const user = username.trim().slice(0, 40);
  switch (type) {
    case 'beacon_flare':
      if (![message.x, message.y, message.z].every(finitePosition)) return null;
      return { type, x: message.x, y: message.y, z: message.z, user };
    case 'radar_ping':
    case 'tactical_ping':
      if (!finitePosition(message.x) || !finitePosition(message.z)) return null;
      return { type, x: message.x, z: message.z, user };
    case 'team_emote': {
      const text = cleanText(message.text, 48);
      if (!text) return null;
      return { type, text, from: user };
    }
    case 'zombie_eliminated': {
      const zType = cleanText(String(message.zType ?? ''), 24);
      if (!zType || !/^[a-zA-Z0-9_-]+$/.test(zType)) return null;
      return { type, zType, from: user };
    }
    case 'vehicle_horn':
      return { type, user };
    default:
      return null;
  }
}

module.exports = { POSITION_LIMIT, sanitizeTeamSignal };
