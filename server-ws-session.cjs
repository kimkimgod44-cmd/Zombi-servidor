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

  // Una conexión nueva solo puede recuperar UNA sesión desconectada.
  const candidates = Array.from(clients.entries())
    .filter(([oldSocket, oldClient]) =>
      oldSocket !== socket && oldClient && oldClient.authenticated &&
      Number(oldClient.accountId) === accountId && Number.isFinite(oldClient.disconnectedAt) &&
      now - oldClient.disconnectedAt >= 0 && now - oldClient.disconnectedAt <= 45000)
    .sort((a, b) => b[1].disconnectedAt - a[1].disconnectedAt);

  const selected = candidates[0];
  if (!selected) return null;

  const [oldSocket, oldClient] = selected;
  for (const key of ['id', 'friends', 'x', 'y', 'z', 'yaw', 'health', 'avatar', 'roomJoinedAt', 'stateSeq']) {
    if (oldClient[key] !== undefined) client[key] = oldClient[key];
  }

  const candidateRoom = oldClient.room ? rooms.get(oldClient.room) || null : null;
  const resumedRoom = candidateRoom && candidateRoom.members?.has(oldSocket) ? candidateRoom : null;
  client.room = resumedRoom ? resumedRoom.code : null;
  client.spectating = null;
  if (oldClient.reconnectTimer) clearTimeout(oldClient.reconnectTimer);

  const changedRooms = [];
  const closedRooms = [];
  for (const room of rooms.values()) {
    const wasMember = room.members?.delete(oldSocket) || false;
    const wasSpectator = room.spectators?.delete(oldSocket) || false;
    const wasWatcher = room.watchers?.delete(oldSocket) || false;

    if (room === resumedRoom && (wasMember || wasWatcher)) {
      room.members.add(socket);
      if (wasWatcher) room.watchers.add(socket);
    }

    if (wasMember || wasSpectator || wasWatcher) {
      if (wasMember) {
        room.revision = (Number(room.revision) || 0) + 1;
        room.host = electRoomHost(room, clients, room.host);
      }
      if (room === resumedRoom) {
        // El nuevo socket conserva exactamente una plaza de jugador.
      } else if (room.members?.size === 0) {
        closedRooms.push(room);
        rooms.delete(room.code);
      }
      changedRooms.push(room);
    }
  }

  clients.delete(oldSocket);
  client.disconnectedAt = null;
  client.reconnectTimer = null;
  return { room: resumedRoom, changedRooms, closedRooms, replacedSockets: [oldSocket] };
}

module.exports = { rebindDisconnectedSession, electRoomHost, buildRoomSnapshot };
