'use strict';

// Límite global de jugadores conectados al servidor (pedido de Yumi: 100).
// Cuenta conexiones WebSocket vivas; quien llega cuando ya hay 100 no entra
// y recibe aviso de servidor lleno. Las sesiones en ventana de reconexión
// (socket cerrado) no ocupan lugar.
const MAX_PLAYERS = 100;

function activePlayers(wss) {
  if (!wss || !wss.clients) return 0;
  let n = 0;
  for (const ws of wss.clients) {
    // 0 = CONNECTING, 1 = OPEN
    if (ws.readyState === 0 || ws.readyState === 1) n += 1;
  }
  return n;
}

// true si esta conexión nueva cabe (ya está dentro de wss.clients al conectar)
function fitsWithinLimit(wss, maxPlayers = MAX_PLAYERS) {
  return activePlayers(wss) <= maxPlayers;
}

module.exports = { MAX_PLAYERS, activePlayers, fitsWithinLimit };
