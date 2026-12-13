'use strict';
// Historial de rangos, temporada mensual, chat privado entre amigos y reportes de jugadores.
// Rutas: /api/season, /api/dm/send, /api/dm/list, /api/dm/threads, /api/report,
//        /api/rewards/reports (dueño), /api/rewards/report/close (dueño)

const DAY = 864e5;
const RANK_MIN = [150, 500, 1000, 2500, 5500, 10000, 20000, 40000, 100000]; // mismos umbrales que RK del juego
const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const DM_KEEP = 300, DM_MAX = 200;
const lastDm = new Map();
let OWNERS = [];

function rankIdx(k) { let r = -1; for (let i = 0; i < RANK_MIN.length; i++) if (k >= RANK_MIN[i]) r = i; return r; }

async function init(pool, owners) {
  OWNERS = owners || [];
  await pool.query(`CREATE TABLE IF NOT EXISTS rank_log (name_lc TEXT NOT NULL, rank_idx INT NOT NULL, at BIGINT NOT NULL, PRIMARY KEY (name_lc, rank_idx))`);
  await pool.query(`CREATE TABLE IF NOT EXISTS season_kills (season TEXT NOT NULL, name_lc TEXT NOT NULL, kills INT NOT NULL DEFAULT 0, PRIMARY KEY (season, name_lc))`);
  await pool.query(`CREATE TABLE IF NOT EXISTS dm_msgs (id SERIAL PRIMARY KEY, from_lc TEXT NOT NULL, to_lc TEXT NOT NULL, text TEXT NOT NULL, created BIGINT NOT NULL)`);
  await pool.query('CREATE INDEX IF NOT EXISTS dm_pair ON dm_msgs (from_lc, to_lc, id)');
  await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS custom_icon TEXT NOT NULL DEFAULT ''");
  await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS custom_banner TEXT NOT NULL DEFAULT ''");
  await pool.query(`CREATE TABLE IF NOT EXISTS reports (id SERIAL PRIMARY KEY, by_lc TEXT NOT NULL, target_lc TEXT NOT NULL,
    reason TEXT NOT NULL, created BIGINT NOT NULL, status TEXT NOT NULL DEFAULT 'open')`);
}

function seasonOf(now) {
  const d = new Date(now);
  const y = d.getUTCFullYear(), m = d.getUTCMonth();
  return { id: y + '-' + String(m + 1).padStart(2, '0'), name: 'Temporada de ' + MONTHS[m] + ' ' + y, ends: Date.UTC(y, m + 1, 1) };
}

// Llamado desde /api/sync con las bajas nuevas de la sesión.
async function onKills(pool, name_lc, oldK, newK) {
  const now = Date.now();
  const s = seasonOf(now);
  const dK = newK - oldK;
  if (dK > 0) await pool.query(`INSERT INTO season_kills (season, name_lc, kills) VALUES ($1,$2,$3)
    ON CONFLICT (season, name_lc) DO UPDATE SET kills = season_kills.kills + $3`, [s.id, name_lc, dK]);
  const a = rankIdx(oldK), b = rankIdx(newK);
  for (let i = a + 1; i <= b; i++) {
    await pool.query('INSERT INTO rank_log (name_lc, rank_idx, at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [name_lc, i, now]);
  }
}

async function who(pool, token) {
  const r = await pool.query('SELECT name_lc, name, ban_until, ban_reason, uid FROM users WHERE token=$1', [String(token || '')]);
  return r.rows[0] || null;
}
async function areFriends(pool, a, b) {
  const r = await pool.query(`SELECT 1 FROM friends WHERE status='accepted' AND ((from_lc=$1 AND to_lc=$2) OR (from_lc=$2 AND to_lc=$1))`, [a, b]);
  return r.rows.length > 0;
}
function uidNum(v) { return parseInt(String(v || '').replace(/\D/g, ''), 10) || 0; }

async function route(url, req, res, pool, h) {
  const p = url.pathname;
  const known = ['/api/cosmetic', '/api/rewards/cosmetic/set', '/api/rewards/rank/set', '/api/season', '/api/rank/history', '/api/dm/send', '/api/dm/list', '/api/dm/threads', '/api/report', '/api/rewards/reports', '/api/rewards/report/close'];
  if (!known.includes(p)) return false;
  const b = await h.readBody(req);
  const now = Date.now();

  if (p === '/api/season') {
    const s = seasonOf(now);
    const top = (await pool.query(`SELECT u.name, u.uid, k.kills FROM season_kills k JOIN users u ON u.name_lc=k.name_lc
      WHERE k.season=$1 ORDER BY k.kills DESC, u.name_lc ASC LIMIT 10`, [s.id])).rows;
    h.send(res, 200, { id: s.id, name: s.name, ends: s.ends, days_left: Math.max(0, Math.ceil((s.ends - now) / DAY)),
      top: top.map(r => ({ n: r.name, uid: String(r.uid || 0).padStart(8, '0'), kills: Number(r.kills) })) });
    return true;
  }

  if (p === '/api/cosmetic') {
    const t = await pool.query('SELECT custom_icon, custom_banner FROM users WHERE uid=$1', [uidNum(b.uid)]);
    if (!t.rows[0]) { h.send(res, 404, { err: 'Jugador no encontrado.' }); return true; }
    h.send(res, 200, { icon: t.rows[0].custom_icon || '', banner: t.rows[0].custom_banner || '' }); return true;
  }

  if (p === '/api/rank/history') {
    const t = await pool.query('SELECT name_lc, name, kills FROM users WHERE uid=$1', [uidNum(b.uid)]);
    if (!t.rows[0]) { h.send(res, 404, { err: 'Jugador no encontrado.' }); return true; }
    const logs = (await pool.query('SELECT rank_idx, at FROM rank_log WHERE name_lc=$1', [t.rows[0].name_lc])).rows;
    const at = {}; for (const l of logs) at[l.rank_idx] = Number(l.at);
    const reached = rankIdx(Number(t.rows[0].kills) || 0);
    const list = [];
    for (let i = 0; i <= reached; i++) list.push({ rank: i, t: at[i] || 0 });
    h.send(res, 200, { list }); return true;
  }

  const me = await who(pool, b.token);
  if (!me) { h.send(res, 401, { err: 'Sesión no válida.' }); return true; }
  const banned = require('./events').banInfo(me);

  if (p === '/api/dm/threads') {
    const f = (await pool.query(`SELECT u.name_lc, u.name, u.uid FROM friends f JOIN users u ON u.name_lc = CASE WHEN f.from_lc=$1 THEN f.to_lc ELSE f.from_lc END
      WHERE f.status='accepted' AND (f.from_lc=$1 OR f.to_lc=$1) ORDER BY u.name ASC`, [me.name_lc])).rows;
    const out = [];
    for (const x of f) {
      const last = (await pool.query(`SELECT text, created, from_lc FROM dm_msgs WHERE (from_lc=$1 AND to_lc=$2) OR (from_lc=$2 AND to_lc=$1) ORDER BY id DESC LIMIT 1`, [me.name_lc, x.name_lc])).rows[0];
      out.push({ n: x.name, uid: String(x.uid || 0).padStart(8, '0'), last: last ? last.text : '', t: last ? Number(last.created) : 0, mine: last ? last.from_lc === me.name_lc : false });
    }
    h.send(res, 200, { list: out }); return true;
  }

  if (p === '/api/dm/send') {
    if (banned) { h.send(res, 403, { err: 'Cuenta baneada: no puedes enviar mensajes.' }); return true; }
    const other = await pool.query('SELECT name_lc, name FROM users WHERE uid=$1', [uidNum(b.uid)]);
    const o = other.rows[0];
    if (!o) { h.send(res, 404, { err: 'Jugador no encontrado.' }); return true; }
    if (!(await areFriends(pool, me.name_lc, o.name_lc))) { h.send(res, 403, { err: 'Solo puedes escribir a tus amigos.' }); return true; }
    const text = String(b.text || '').replace(/\s+/g, ' ').trim();
    if (text.length < 1 || text.length > DM_MAX) { h.send(res, 400, { err: 'El mensaje debe tener de 1 a ' + DM_MAX + ' caracteres.' }); return true; }
    if (now - (lastDm.get(me.name_lc) || 0) < 1500) { h.send(res, 429, { err: 'Espera un momento antes de escribir otra vez.' }); return true; }
    lastDm.set(me.name_lc, now);
    await pool.query('INSERT INTO dm_msgs (from_lc, to_lc, text, created) VALUES ($1,$2,$3,$4)', [me.name_lc, o.name_lc, text, now]);
    await pool.query(`DELETE FROM dm_msgs WHERE id < (SELECT id FROM dm_msgs WHERE (from_lc=$1 AND to_lc=$2) OR (from_lc=$2 AND to_lc=$1) ORDER BY id DESC OFFSET $3 LIMIT 1)
      AND ((from_lc=$1 AND to_lc=$2) OR (from_lc=$2 AND to_lc=$1))`, [me.name_lc, o.name_lc, DM_KEEP]);
    h.send(res, 200, { ok: true }); return true;
  }

  if (p === '/api/dm/list') {
    const o = await pool.query('SELECT name_lc, name FROM users WHERE uid=$1', [uidNum(b.uid)]);
    if (!o.rows[0]) { h.send(res, 404, { err: 'Jugador no encontrado.' }); return true; }
    const after = Math.max(0, parseInt(b.after, 10) || 0);
    const rows = (await pool.query(`SELECT id, from_lc, text, created FROM dm_msgs
      WHERE id > $3 AND ((from_lc=$1 AND to_lc=$2) OR (from_lc=$2 AND to_lc=$1)) ORDER BY id DESC LIMIT 60`, [me.name_lc, o.rows[0].name_lc, after])).rows;
    h.send(res, 200, { list: rows.reverse().map(r => ({ id: Number(r.id), mine: r.from_lc === me.name_lc, text: r.text, t: Number(r.created) })) }); return true;
  }

  if (p === '/api/report') {
    if (banned) { h.send(res, 403, { err: 'Cuenta baneada.' }); return true; }
    const t = await pool.query('SELECT name_lc, name FROM users WHERE uid=$1', [uidNum(b.uid)]);
    if (!t.rows[0]) { h.send(res, 404, { err: 'Jugador no encontrado.' }); return true; }
    if (t.rows[0].name_lc === me.name_lc) { h.send(res, 400, { err: 'No puedes reportarte a ti mismo.' }); return true; }
    const reason = String(b.reason || '').trim();
    if (reason.length < 5 || reason.length > 200) { h.send(res, 400, { err: 'Escribe el motivo (de 5 a 200 caracteres).' }); return true; }
    const dup = await pool.query(`SELECT 1 FROM reports WHERE by_lc=$1 AND target_lc=$2 AND status='open'`, [me.name_lc, t.rows[0].name_lc]);
    if (dup.rows.length) { h.send(res, 409, { err: 'Ya enviaste un reporte de este jugador.' }); return true; }
    await pool.query('INSERT INTO reports (by_lc, target_lc, reason, created) VALUES ($1,$2,$3,$4)', [me.name_lc, t.rows[0].name_lc, reason, now]);
    h.send(res, 200, { ok: true }); return true;
  }

  // Solo dueño
  if (!OWNERS.includes(me.name_lc)) { h.send(res, 403, { err: 'Solo el dueño puede usar esto.' }); return true; }
  if (p === '/api/rewards/reports') {
    const rows = (await pool.query(`SELECT r.id, r.reason, r.created, b.name AS by_name, t.name AS target_name, t.uid AS target_uid, t.kills AS target_kills
      FROM reports r JOIN users b ON b.name_lc=r.by_lc JOIN users t ON t.name_lc=r.target_lc
      WHERE r.status='open' ORDER BY r.id DESC LIMIT 100`)).rows;
    h.send(res, 200, { list: rows.map(r => ({ id: Number(r.id), reason: r.reason, t: Number(r.created), by: r.by_name,
      target: r.target_name, uid: String(r.target_uid || 0).padStart(8, '0'), kills: Number(r.target_kills) || 0 })) }); return true;
  }
  if (p === '/api/rewards/cosmetic/set') {
    const t = await pool.query('SELECT name_lc FROM users WHERE uid=$1', [uidNum(b.uid)]);
    if (!t.rows[0]) { h.send(res, 404, { err: 'Jugador no encontrado.' }); return true; }
    const okImg = (v, max) => v === '' || (typeof v === 'string' && v.length <= max && /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+\/=]+$/.test(v));
    if (b.icon !== undefined && !okImg(b.icon, 200000)) { h.send(res, 400, { err: 'El icono debe ser PNG, JPG, WEBP o GIF de máximo ~150 KB.' }); return true; }
    if (b.banner !== undefined && !okImg(b.banner, 600000)) { h.send(res, 400, { err: 'El banner debe ser PNG, JPG, WEBP o GIF de máximo ~450 KB.' }); return true; }
    if (b.icon !== undefined) await pool.query('UPDATE users SET custom_icon=$2 WHERE name_lc=$1', [t.rows[0].name_lc, b.icon]);
    if (b.banner !== undefined) await pool.query('UPDATE users SET custom_banner=$2 WHERE name_lc=$1', [t.rows[0].name_lc, b.banner]);
    h.send(res, 200, { ok: true }); return true;
  }
  if (p === '/api/rewards/rank/set') {
    const t = await pool.query('SELECT name_lc FROM users WHERE uid=$1', [uidNum(b.uid)]);
    if (!t.rows[0]) { h.send(res, 404, { err: 'Jugador no encontrado.' }); return true; }
    const r = parseInt(b.rank, 10);
    if (!(r >= 0 && r < RANK_MIN.length)) { h.send(res, 400, { err: 'Rango no válido (1 a 9).' }); return true; }
    const kills = RANK_MIN[r];
    await pool.query('UPDATE users SET kills=$2 WHERE name_lc=$1', [t.rows[0].name_lc, kills]);
    for (let i = 0; i <= r; i++) await pool.query('INSERT INTO rank_log (name_lc, rank_idx, at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [t.rows[0].name_lc, i, Date.now()]);
    h.send(res, 200, { ok: true, kills }); return true;
  }
  if (p === '/api/rewards/report/close') {
    await pool.query(`UPDATE reports SET status='closed' WHERE id=$1`, [parseInt(b.id, 10) || 0]);
    h.send(res, 200, { ok: true }); return true;
  }
  return false;
}

module.exports = { init, route, onKills, rankIdx, seasonOf };
