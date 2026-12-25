'use strict';

function findUniqueSocketRecipient(entries, options = {}) {
  const {
    sender = null,
    targetId = '',
    targetUsername = '',
    openState
  } = options;
  const id = String(targetId || '').trim();
  const username = String(targetUsername || '').trim().toLowerCase();
  if (!id && !username) return null;
  const matches = [];
  for (const entry of entries || []) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const [socket, client] = entry;
    if (!socket || !client || socket === sender) continue;
    if (openState !== undefined && socket.readyState !== openState) continue;
    const matched = id
      ? String(client.id || '') === id
      : String(client.username || '').trim().toLowerCase() === username;
    if (matched) matches.push(entry);
    if (matches.length > 1) return null;
  }
  return matches.length === 1 ? matches[0] : null;
}

module.exports = { findUniqueSocketRecipient };
