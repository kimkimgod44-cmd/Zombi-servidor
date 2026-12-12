'use strict';
// Salas públicas del mundo. El anfitrión publica su ID de sala y manda un latido cada 30 s;
// la lista muestra las salas con latido reciente, de la más nueva a la más antigua.
const TTL_MS = 90 * 1000;          // sin latido en 90 s = sala cerrada
const CLEAN_AFTER_MS = 60 * 60e3;  // se borra de la tabla tras 1 h sin latido
const MAX_LIST = 60;
const CODE_RE = /^[A-HJ-NP-Z2-9]{6}$/; // mismo alfabeto que genera el juego (sin 0, O, 1, I)

async function init(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS rooms (
    code TEXT PRIMARY KEY, name TEXT NOT NULL, host TEXT NOT NULL,
    players INT NOT NULL DEFAULT 1, max INT NOT NULL DEFAULT 8,
    created BIGINT NOT NULL, seen BIGINT NOT NULL)`);
  await pool.query('CREATE INDEX IF NOT EXISTS rooms_created ON rooms (created DESC)');
  setInterval(() => {
    pool.query('DELETE FROM rooms WHERE seen < $1', [Date.now() - CLEAN_AFTER_MS]).catch(() => {});
  }, 10 * 60e3).unref();
}

// Quita caracteres de marcado y recorta; evita nombres vacíos o muy largos.
function clean(v, n) {
  return String(v == null ? '' : v).replace(/[<>&"'`]/g, '').replace(/\s+/g, ' ').trim().slice(0, n);
}

async function route(url, req, res, pool, { send, readBody }) {
  const p = url.pathname;
  if (p === '/api/rooms' && req.method === 'GET') {
    const q = await pool.query(
      'SELECT code, name, host, players, max, created FROM rooms WHERE seen > $1 ORDER BY created DESC LIMIT $2',
      [Date.now() - TTL_MS, MAX_LIST]);
    send(res, 200, { rooms: q.rows });
    return true;
  }
  if ((p === '/api/rooms/publish' || p === '/api/rooms/close') && req.method === 'POST') {
    const raw = await readBody(req);
    let b = {};
    try { b = typeof raw === 'string' ? JSON.parse(raw || '{}') : (raw || {}); } catch (e) { b = {}; }
    const code = String(b.code || '').toUpperCase();
    if (!CODE_RE.test(code)) { send(res, 400, { error: 'ID de sala no válido' }); return true; }
    if (p === '/api/rooms/close') {
      await pool.query('DELETE FROM rooms WHERE code = $1', [code]);
      send(res, 200, { ok: true });
      return true;
    }
    const name = clean(b.name, 24) || 'Sala';
    const host = clean(b.host, 14) || 'Jugador';
    const players = Math.min(8, Math.max(1, (Number(b.players) | 0) || 1));
    const max = Math.min(8, Math.max(players, (Number(b.max) | 0) || 8));
    const now = Date.now();
    // created se conserva en los latidos: la sala aparece según cuándo se abrió
    await pool.query(
      `INSERT INTO rooms (code, name, host, players, max, created, seen) VALUES ($1,$2,$3,$4,$5,$6,$6)
       ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, host = EXCLUDED.host,
         players = EXCLUDED.players, max = EXCLUDED.max, seen = EXCLUDED.seen`,
      [code, name, host, players, max, now]);
    send(res, 200, { ok: true });
    return true;
  }
  return false;
}

module.exports = { init, route, _clean: clean, _CODE_RE: CODE_RE };
