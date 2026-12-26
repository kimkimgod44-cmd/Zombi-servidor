'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { rebindDisconnectedSession, electRoomHost, buildRoomSnapshot } = require('../server-ws-session.cjs');

const sock = (readyState = 1) => ({ readyState });
const client = (accountId, id, extra = {}) => ({
  accountId, id, authenticated: true, username: 'Player',
  x: 12, y: 2, z: 9, yaw: 1.5, health: 73, ...extra
});

test('reconnect restores the same player ID, room slot and state inside grace window', () => {
  const oldSocket = sock(3), newSocket = sock();
  const oldClient = client(7, 'p_old', { room: 'ROOM1', disconnectedAt: 1000, stateSeq: 19 });
  const newClient = client(7, 'p_new');
  const room = { code: 'ROOM1', host: 'p_old', members: new Set([oldSocket]), spectators: new Set(), watchers: new Set(), revision: 1 };
  const clients = new Map([[oldSocket, oldClient], [newSocket, newClient]]);
  const rooms = new Map([['ROOM1', room]]);
  const result = rebindDisconnectedSession({ socket: newSocket, client: newClient, clients, rooms, now: 2000 });
  assert.equal(result.room, room);
  assert.equal(newClient.id, 'p_old');
  assert.equal(newClient.x, 12);
  assert.equal(newClient.health, 73);
  assert.equal(newClient.stateSeq, 19);
  assert.equal(newClient.room, 'ROOM1');
  assert.equal(room.members.has(newSocket), true);
  assert.equal(room.members.has(oldSocket), false);
  assert.equal(clients.has(oldSocket), false);
});

test('does not restore expired sessions or sessions from another account', () => {
  const oldSocket = sock(3), newSocket = sock();
  const oldClient = client(7, 'p_old', { room: 'ROOM1', disconnectedAt: 1000 });
  const newClient = client(8, 'p_new');
  const room = { code: 'ROOM1', host: 'p_old', members: new Set([oldSocket]), spectators: new Set(), watchers: new Set() };
  const clients = new Map([[oldSocket, oldClient], [newSocket, newClient]]);
  const rooms = new Map([['ROOM1', room]]);
  assert.equal(rebindDisconnectedSession({ socket: newSocket, client: newClient, clients, rooms, now: 47001 }), null);
  assert.equal(room.members.has(oldSocket), true);
  assert.equal(rebindDisconnectedSession({ socket: newSocket, client: newClient, clients, rooms, now: 2000 }), null);
});

test('host election keeps a connected host and promotes first connected member if host left', () => {
  const a = sock(), b = sock();
  const clients = new Map([[a, client(1, 'p1')], [b, client(2, 'p2')]]);
  const room = { members: new Set([a, b]) };
  assert.equal(electRoomHost(room, clients, 'p2'), 'p2');
  assert.equal(electRoomHost(room, clients, 'missing'), 'p1');
  clients.get(a).disconnectedAt = 123;
  assert.equal(electRoomHost(room, clients, 'p1'), 'p2');
});

test('room snapshot contains authoritative host, revision, start status and connection state', () => {
  const a = sock(), b = sock();
  const clients = new Map([[a, client(1, 'p1')], [b, client(2, 'p2', { disconnectedAt: 1 })]]);
  const snapshot = buildRoomSnapshot({ code: 'ROOM1', host: 'p1', started: true, revision: 4, members: new Set([a,b]) }, clients);
  assert.equal(snapshot.started, true);
  assert.equal(snapshot.hostId, 'p1');
  assert.equal(snapshot.revision, 4);
  assert.deepEqual(snapshot.players.map((p) => p.connected), [true, false]);
  assert.deepEqual(snapshot.players.map((p) => p.seq), [0, 0]);
});

test('room snapshots sanitize invalid coordinates, health and negative sequence values', () => {
  const a = sock();
  const clients = new Map([[a, client(1, 'p1', {
    x: Infinity, y: NaN, z: -Infinity, yaw: 'bad',
    health: -25, stateSeq: -3
  })]]);
  const snapshot = buildRoomSnapshot({
    code: 'ROOM2', host: 'p1', started: false, revision: 2, members: new Set([a])
  }, clients);
  assert.deepEqual(
    { x: snapshot.players[0].x, y: snapshot.players[0].y, z: snapshot.players[0].z, yaw: snapshot.players[0].yaw },
    { x: 0, y: 0, z: 16, yaw: 0 }
  );
  assert.equal(snapshot.players[0].health, 0);
  assert.equal(snapshot.players[0].seq, 0);
});

test('rebind increments room revision and preserves the host slot without duplicating membership', () => {
  const oldSocket = sock(3), newSocket = sock();
  const oldClient = client(7, 'p_old', { room: 'ROOM1', disconnectedAt: 1000, stateSeq: 4 });
  const newClient = client(7, 'p_new');
  const room = { code: 'ROOM1', host: 'p_old', members: new Set([oldSocket]), spectators: new Set(), watchers: new Set(), revision: 8 };
  const clients = new Map([[oldSocket, oldClient], [newSocket, newClient]]);
  const rooms = new Map([['ROOM1', room]]);
  const result = rebindDisconnectedSession({ socket: newSocket, client: newClient, clients, rooms, now: 2000 });
  assert.ok(result);
  assert.equal(room.revision, 9);
  assert.equal(room.host, 'p_old');
  assert.equal(room.members.size, 1);
  assert.equal(room.members.has(newSocket), true);
  assert.equal(clients.has(oldSocket), false);
  assert.equal(clients.get(newSocket).id, 'p_old');
});

test('one reconnect cannot attach the same socket to multiple stale rooms for one account', () => {
  const olderSocket = sock(3), newerSocket = sock(3), newSocket = sock();
  const olderClient = client(7, 'p_older', { room: 'ROOM1', disconnectedAt: 1000 });
  const newerClient = client(7, 'p_newer', { room: 'ROOM2', disconnectedAt: 1500 });
  const newClient = client(7, 'p_fresh');
  const room1 = { code: 'ROOM1', host: 'p_older', members: new Set([olderSocket]), spectators: new Set(), watchers: new Set(), revision: 1 };
  const room2 = { code: 'ROOM2', host: 'p_newer', members: new Set([newerSocket]), spectators: new Set(), watchers: new Set(), revision: 3 };
  const clients = new Map([[olderSocket, olderClient], [newerSocket, newerClient], [newSocket, newClient]]);
  const rooms = new Map([['ROOM1', room1], ['ROOM2', room2]]);
  const result = rebindDisconnectedSession({ socket: newSocket, client: newClient, clients, rooms, now: 2000 });
  assert.equal(result.room, room2);
  assert.equal(newClient.room, 'ROOM2');
  assert.equal(room2.members.has(newSocket), true);
  assert.equal(room1.members.has(newSocket), false);
  assert.equal(room1.members.has(olderSocket), true);
  assert.equal(room2.members.has(newerSocket), false);
  assert.equal(clients.has(olderSocket), true);
  assert.equal(clients.has(newerSocket), false);
  assert.equal(clients.get(newSocket).id, 'p_newer');
});

test('reconnect cleans a legacy duplicate membership and restores only the declared room', () => {
  const oldSocket = sock(3), newSocket = sock();
  const oldClient = client(7, 'p_old', { room: 'ROOM2', disconnectedAt: 1000 });
  const newClient = client(7, 'p_new');
  const room1 = { code: 'ROOM1', host: 'p_old', members: new Set([oldSocket]), spectators: new Set(), watchers: new Set(), revision: 1 };
  const room2 = { code: 'ROOM2', host: 'p_old', members: new Set([oldSocket]), spectators: new Set(), watchers: new Set(), revision: 2 };
  const clients = new Map([[oldSocket, oldClient], [newSocket, newClient]]);
  const rooms = new Map([['ROOM1', room1], ['ROOM2', room2]]);
  const result = rebindDisconnectedSession({ socket: newSocket, client: newClient, clients, rooms, now: 2000 });
  assert.equal(result.room, room2);
  assert.equal(rooms.has('ROOM1'), false);
  assert.equal(room1.members.has(newSocket), false);
  assert.equal(room2.members.has(newSocket), true);
  assert.equal(room2.members.size, 1);
  assert.deepEqual(result.closedRooms, [room1]);
});
