'use strict';

function electRoomHost(room, clients, currentHost = null) {
  if (!room || !room.members) return null;
  const members = Array.from(room.members)
    .map((socket) => [socket, clients.get(socket)])
    .filter(([socket, client]) => socket && client && !client.disconnectedAt);
  const current = members.find(([, client]) => client.id === currentHost);
  return current ? current[1].id : (members[0] ? members[0][1].id : null);
}

function buildRoomSnapshot(room, clients) {
  if (!room || !room.members) return null;
  const players = Array.from(room.members)
    .map((socket) => clients.get(socket))
    .filter(Boolean)
    .map((player) => ({
      id: player.id,
      username: player.username,
      x: Number.isFinite(player.x) ? player.x : 0,
      y: Number.isFinite(player.y) ? player.y : 0,
      z: Number.isFinite(player.z) ? player.z : 16,
      yaw: Number.isFinite(player.yaw) ? player.yaw : 0,
      health: Number.isFinite(player.health) ? Math.max(0, Math.min(100, player.health)) : 100,
      seq: Number.isSafeInteger(player.stateSeq) && player.stateSeq >= 0 ? player.stateSeq : 0,
      connected: !player.disconnectedAt
    }));
  return {
    code: room.code,
    hostId: room.host,
    started: room.started === true,
    revision: Number.isSafeInteger(room.revision) ? room.revision : 0,
    players,
    zombies: Array.isArray(room.zombies) ? room.zombies : [],
    zombieSeq: Number.isSafeInteger(room.zombieSeq) ? room.zombieSeq : 0
  };
}

function rebindDisconnectedSession({ socket, client, clients, rooms, now = Date.now() }) {
  if (!socket || !client || !client.authenticated || !clients || !rooms) return null;
  const accountId = Number(client.accountId);
  if (!Number.isSafeInteger(accountId) || accountId <= 0) return null;
  let resumed = null;
  const replacedSockets = [];
  for (const [oldSocket, oldClient] of Array.from(clients.entries())) {
    if (oldSocket === socket || !oldClient || !oldClient.authenticated ||
        Number(oldClient.accountId) !== accountId || !oldClient.disconnectedAt) continue;
    if (now - oldClient.disconnectedAt > 45000) continue;
    if (!resumed) {
      for (const key of ['id', 'room', 'friends', 'x', 'y', 'z', 'yaw', 'health', 'avatar', 'spectating', 'roomJoinedAt', 'stateSeq']) {
        if (oldClient[key] !== undefined) client[key] = oldClient[key];
      }
      resumed = { room: oldClient.room ? rooms.get(oldClient.room) || null : null };
    }
    if (oldClient.reconnectTimer) clearTimeout(oldClient.reconnectTimer);
    for (const room of rooms.values()) {
      if (room.members?.delete(oldSocket)) room.members.add(socket);
      if (room.spectators?.delete(oldSocket)) room.spectators.add(socket);
      if (room.watchers?.delete(oldSocket)) room.watchers.add(socket);
      if (room.members?.has(socket)) {
        room.revision = (Number(room.revision) || 0) + 1;
        room.host = electRoomHost(room, clients, room.host);
      }
    }
    clients.delete(oldSocket);
    replacedSockets.push(oldSocket);
  }
  client.disconnectedAt = null;
  client.reconnectTimer = null;
  if (replacedSockets.length) clients.set(socket, client);
  return replacedSockets.length ? { ...resumed, replacedSockets } : null;
}

module.exports = { rebindDisconnectedSession, electRoomHost, buildRoomSnapshot };
