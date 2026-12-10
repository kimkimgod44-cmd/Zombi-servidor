'use strict';
// Cuentas, estadísticas y tops del juego, guardadas en PostgreSQL (Render).
// Variables de entorno: DATABASE_URL (obligatoria), OWNER_NAMES (nombres de propietario, separados por coma).
const crypto = require('crypto');
let Pool = null;
try { Pool = require('pg').Pool; } catch (e) { console.error('[cuentas] falta el módulo pg: ejecuta npm install'); }
const OWNERS = (process.env.OWNER_NAMES || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const pool = Pool && process.env.DATABASE_URL
  ? new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.DATABASE_SSL === '0' ? false : { rejectUnauthorized: false }, max: 5 })
  : null;
const TOP_COLS = { kills: 'kills', pts: 'pts', rounds: 'rounds', games: 'games', best: 'best', bw: 'bw' };
const NAME_RE = /^[\p{L}\p{N}_ .-]{3,16}$/u;

async function init() {
  if (!pool) { console.error('[cuentas] falta DATABASE_URL: las cuentas no funcionarán'); return; }
  await pool.query(`CREATE TABLE IF NOT EXISTS users (
    name_lc TEXT PRIMARY KEY, name TEXT NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL, token TEXT,
    kills INT NOT NULL DEFAULT 0, pts INT NOT NULL DEFAULT 0, rounds INT NOT NULL DEFAULT 0,
    games INT NOT NULL DEFAULT 0, best INT NOT NULL DEFAULT 0, bw INT NOT NULL DEFAULT 0,
    created BIGINT NOT NULL)`);
  await pool.query('CREATE INDEX IF NOT EXISTS users_kills ON users (kills DESC)');
  console.log('[cuentas] base de datos lista');
}

function publicUser(r) {
  return { n: r.name, kills: r.kills, pts: r.pts, rounds: r.rounds, games: r.games, best: r.best, bw: r.bw, verified: OWNERS.includes(r.name_lc) };
}
function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((ok) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 8192) req.destroy(); });
    req.on('end', () => { try { ok(b ? JSON.parse(b) : {}); } catch (e) { ok({}); } });
    req.on('error', () => ok({}));
  });
}
function num(v) { const n = Math.floor(Number(v) || 0); return n < 0 ? 0 : Math.min(n, 1e9); }
function hashPw(pw, salt) { return crypto.scryptSync(pw, salt, 32).toString('hex'); }

// Devuelve true si la petición era de la API (y ya fue respondida).
async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  if (!url.pathname.startsWith('/api/')) return false;
  if (req.method === 'OPTIONS') { send(res, 204, {}); return true; }
  if (url.pathname === '/api/ping') { send(res, 200, { ok: true }); return true; }
  if (!pool) { send(res, 503, { err: 'El servidor no tiene base de datos configurada.' }); return true; }
  try {
    if (url.pathname === '/api/register' && req.method === 'POST') {
      const b = await readBody(req);
      const name = String(b.name || '').trim(), pw = String(b.pw || '');
      if (!NAME_RE.test(name)) { send(res, 400, { err: 'Usuario de 3 a 16 caracteres: letras, números, espacios, _ . -' }); return true; }
      if (pw.length < 4 || pw.length > 32) { send(res, 400, { err: 'La contraseña debe tener de 4 a 32 caracteres.' }); return true; }
      const key = name.toLowerCase(), salt = crypto.randomBytes(16).toString('hex'), token = crypto.randomBytes(24).toString('hex');
      const q = await pool.query(
        'INSERT INTO users (name_lc, name, salt, hash, token, created) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (name_lc) DO NOTHING RETURNING *',
        [key, name, salt, hashPw(pw, salt), token, Date.now()]);
      if (!q.rows.length) { send(res, 409, { err: 'Ese usuario ya existe.' }); return true; }
      send(res, 200, { token, user: publicUser(q.rows[0]) });
      return true;
    }
    if (url.pathname === '/api/login' && req.method === 'POST') {
      const b = await readBody(req);
      const key = String(b.name || '').trim().toLowerCase(), pw = String(b.pw || '');
      const q = await pool.query('SELECT * FROM users WHERE name_lc=$1', [key]);
      const r = q.rows[0];
      if (!r || hashPw(pw, r.salt) !== r.hash) { send(res, 401, { err: 'Usuario o contraseña incorrectos.' }); return true; }
      const token = crypto.randomBytes(24).toString('hex');
      await pool.query('UPDATE users SET token=$1 WHERE name_lc=$2', [token, key]);
      send(res, 200, { token, user: publicUser(r) });
      return true;
    }
    if (url.pathname === '/api/sync' && req.method === 'POST') {
      const b = await readBody(req), d = b.d || {};
      const q = await pool.query(
        `UPDATE users SET kills=kills+$2, pts=pts+$3, rounds=rounds+$4, games=games+$5,
           best=GREATEST(best,$6), bw=GREATEST(bw,$7)
         WHERE token=$1 AND token IS NOT NULL RETURNING *`,
        [String(b.token || ''), num(d.kills), num(d.pts), num(d.rounds), num(d.games), num(d.best), num(d.bw)]);
      if (!q.rows.length) { send(res, 401, { err: 'Sesión caducada: vuelve a iniciar sesión.' }); return true; }
      send(res, 200, { ok: true, user: publicUser(q.rows[0]) });
      return true;
    }
    if (url.pathname === '/api/top' && req.method === 'GET') {
      const col = TOP_COLS[url.searchParams.get('f')] || 'kills';
      const q = await pool.query(`SELECT * FROM users ORDER BY ${col} DESC, name_lc ASC LIMIT 50`);
      send(res, 200, { list: q.rows.map(publicUser) });
      return true;
    }
    send(res, 404, { err: 'Ruta no encontrada.' });
    return true;
  } catch (e) {
    console.error('[cuentas]', e.message);
    send(res, 500, { err: 'Error del servidor. Inténtalo de nuevo.' });
    return true;
  }
}

module.exports = { init, handle };
