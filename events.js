'use strict';
// Eventos (los crea el dueño desde la app de administración) y baneos.
// Jugador: /api/events (lista activa), /api/events/claim (reclamar). Saldo y baneo: /api/wallet.
const PERM = 8640000000000000; // "permanente" (máximo de fecha en JS)
const UNIT = { minutes: 60000, hours: 3600000, days: 86400000, weeks: 604800000, months: 2592000000, years: 31536000000 };
let OWNERS = [];

async function init(pool, owners) {
  OWNERS = owners || [];
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS ban_until BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS ban_reason TEXT NOT NULL DEFAULT ''`);
  await pool.query(`CREATE TABLE IF NOT EXISTS events (
    id SERIAL PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', image TEXT NOT NULL DEFAULT '',
    starts BIGINT NOT NULL, ends BIGINT NOT NULL, rewards TEXT NOT NULL, missions TEXT NOT NULL DEFAULT '[]',
    created BIGINT NOT NULL, deleted BOOLEAN NOT NULL DEFAULT FALSE)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS event_claims (
    event_id INT NOT NULL, name_lc TEXT NOT NULL, at BIGINT NOT NULL, PRIMARY KEY (event_id, name_lc))`);
  await pool.query(`CREATE TABLE IF NOT EXISTS event_missions (
    event_id INT NOT NULL, name_lc TEXT NOT NULL, idx INT NOT NULL, done BOOLEAN NOT NULL DEFAULT FALSE,
    PRIMARY KEY (event_id, name_lc, idx))`);
}

function banInfo(r) {
  const now = Date.now();
  if (!r || !(Number(r.ban_until) > now)) return null;
  const perm = Number(r.ban_until) >= PERM;
  return { banned: true, perm, until: perm ? 0 : Number(r.ban_until), reason: r.ban_reason || '' };
}

async function listFor(pool, name) {
  const now = Date.now();
  const evs = (await pool.query('SELECT id, title, body, image, starts, ends, rewards, missions FROM events WHERE NOT deleted AND ends > $1 AND starts <= $1 ORDER BY id DESC LIMIT 20', [now])).rows;
  const out = [];
  for (const e of evs) {
    const claimed = (await pool.query('SELECT 1 FROM event_claims WHERE event_id=$1 AND name_lc=$2', [e.id, name])).rows.length > 0;
    const missions = JSON.parse(e.missions || '[]');
    const done = (await pool.query('SELECT idx FROM event_missions WHERE event_id=$1 AND name_lc=$2 AND done', [e.id, name])).rows.map(r => r.idx);
    const mdone = missions.map((_, i) => done.includes(i));
    out.push({ id: e.id, title: e.title, body: e.body, image: e.image, ends: Number(e.ends), rewards: JSON.parse(e.rewards), missions, missionsDone: mdone, claimed, can_claim: !claimed && mdone.every(Boolean) });
  }
  return out;
}

// Todos los eventos (activos, terminados y próximos) para la pantalla de eventos del lobby.
async function listAll(pool, name) {
  const now = Date.now();
  const evs = (await pool.query('SELECT id, title, body, image, starts, ends, rewards, missions FROM events WHERE NOT deleted ORDER BY id DESC LIMIT 50')).rows;
  const out = [];
  for (const e of evs) {
    const claimed = (await pool.query('SELECT 1 FROM event_claims WHERE event_id=$1 AND name_lc=$2', [e.id, name])).rows.length > 0;
    const missions = JSON.parse(e.missions || '[]');
    const done = (await pool.query('SELECT idx FROM event_missions WHERE event_id=$1 AND name_lc=$2 AND done', [e.id, name])).rows.map(r => r.idx);
    const mdone = missions.map((_, i) => done.includes(i));
    const status = Number(e.starts) > now ? 'upcoming' : Number(e.ends) > now ? 'active' : 'ended';
    out.push({ id: e.id, title: e.title, body: e.body, image: e.image, starts: Number(e.starts), ends: Number(e.ends), status,
      rewards: JSON.parse(e.rewards), missions, missionsDone: mdone, claimed, can_claim: status === 'active' && !claimed && mdone.every(Boolean) });
  }
  return out;
}

async function route(url, req, res, pool, h) {
  const p = url.pathname;
  if (!p.startsWith('/api/events') && p !== '/api/rewards/event/create' && !p.startsWith('/api/rewards/event/') && p !== '/api/rewards/ban' && p !== '/api/rewards/unban' && p !== '/api/rewards/bans') return false;
  const b = await h.readBody(req);

  // ----- jugador -----
  if (p === '/api/events' || p === '/api/events/claim' || p === '/api/events/all') {
    const me = await pool.query('SELECT name_lc, ban_until, ban_reason FROM users WHERE token=$1', [String(b.token || '')]);
    if (!me.rows.length) { h.send(res, 401, { err: 'Sesión no válida.' }); return true; }
    const name = me.rows[0].name_lc;
    if (p === '/api/events') { h.send(res, 200, { list: await listFor(pool, name) }); return true; }
    if (p === '/api/events/all') { h.send(res, 200, { list: await listAll(pool, name) }); return true; }
    const id = parseInt(b.id, 10) || 0;
    const ev = (await pool.query('SELECT * FROM events WHERE id=$1 AND NOT deleted', [id])).rows[0];
    const now = Date.now();
    if (!ev || Number(ev.ends) <= now || Number(ev.starts) > now) { h.send(res, 400, { err: 'Este evento no está activo.' }); return true; }
    const missions = JSON.parse(ev.missions || '[]');
    if (missions.length) {
      const d = (await pool.query('SELECT idx FROM event_missions WHERE event_id=$1 AND name_lc=$2 AND done', [id, name])).rows.map(r => r.idx);
      if (!missions.every((_, i) => d.includes(i))) { h.send(res, 400, { err: 'Aún te faltan misiones por completar.' }); return true; }
    }
    const ins = await pool.query('INSERT INTO event_claims (event_id, name_lc, at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1', [id, name, now]);
    if (!ins.rows.length) { h.send(res, 400, { err: 'Ya reclamaste este premio.' }); return true; }
    const rw = JSON.parse(ev.rewards || '{}');
    const u = (await pool.query('SELECT items FROM users WHERE name_lc=$1', [name])).rows[0];
    const prev = JSON.parse(u.items || '[]');
    const add = (rw.items || []).filter(x => !prev.includes(x));
    await pool.query('UPDATE users SET coins = coins + $2, gems = gems + $3, items = $4, verified_grant = verified_grant OR $5 WHERE name_lc=$1',
      [name, Number(rw.coins) || 0, Number(rw.gems) || 0, JSON.stringify([...prev, ...add]), !!rw.verified]);
    h.send(res, 200, { ok: true }); return true;
  }

  // ----- dueño -----
  const me = await pool.query('SELECT name_lc FROM users WHERE token=$1', [String(b.token || '')]);
  if (!me.rows.length) { h.send(res, 401, { err: 'Sesión no válida.' }); return true; }
  if (!OWNERS.includes(me.rows[0].name_lc)) { h.send(res, 403, { err: 'Solo el dueño puede usar esto.' }); return true; }
  const { targets } = require('./rewards');

  if (p === '/api/rewards/event/create') {
    const title = String(b.title || '').trim(), body = String(b.body || '').trim();
    const image = String(b.image || '');
    if (title.length < 1 || title.length > 60) { h.send(res, 400, { err: 'El título es obligatorio (máximo 60 caracteres).' }); return true; }
    if (image && (!image.startsWith('data:image/') || image.length > 350000)) { h.send(res, 400, { err: 'La imagen no es válida o es muy pesada.' }); return true; }
    const amount = Math.floor(Number(b.amount) || 0), unit = String(b.unit || '');
    if (!UNIT[unit] || amount < 1 || amount > 1000) { h.send(res, 400, { err: 'Indica la duración del evento.' }); return true; }
    const rw = b.reward || {};
    const reward = { coins: Math.max(0, Math.min(1e9, Math.floor(Number(rw.coins) || 0))), gems: Math.max(0, Math.min(1e9, Math.floor(Number(rw.gems) || 0))), verified: !!rw.verified, items: (Array.isArray(rw.items) ? rw.items : []).map(x => String(x).trim()).filter(x => /^[a-z0-9_-]{1,40}$/i.test(x)) };
    const missions = (Array.isArray(b.missions) ? b.missions : []).map(x => String(x).trim()).filter(Boolean).slice(0, 10);
    if (missions.some(m => m.length > 120)) { h.send(res, 400, { err: 'Cada misión debe tener máximo 120 caracteres.' }); return true; }
    const now = Date.now();
    const r = await pool.query('INSERT INTO events (title, body, image, starts, ends, rewards, missions, created) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
      [title, body.slice(0, 400), image, now, now + amount * UNIT[unit], JSON.stringify(reward), JSON.stringify(missions), now]);
    h.send(res, 200, { ok: true, id: r.rows[0].id }); return true;
  }
  if (p === '/api/rewards/event/list') {
    const q = await pool.query('SELECT e.id, e.title, e.body, e.starts, e.ends, e.rewards, e.missions, (SELECT count(*) FROM event_claims c WHERE c.event_id=e.id) AS claims, (e.image <> \'\') AS has_image FROM events e WHERE NOT e.deleted ORDER BY e.id DESC LIMIT 50');
    h.send(res, 200, { list: q.rows.map(r => ({ id: r.id, title: r.title, body: r.body, starts: Number(r.starts), ends: Number(r.ends), rewards: JSON.parse(r.rewards), missions: JSON.parse(r.missions || '[]'), claims: Number(r.claims), has_image: r.has_image })) }); return true;
  }
  if (p === '/api/rewards/event/claimers') {
    const id = parseInt(b.id, 10) || 0;
    const ev = (await pool.query('SELECT missions FROM events WHERE id=$1', [id])).rows[0];
    if (!ev) { h.send(res, 404, { err: 'Evento no encontrado.' }); return true; }
    const missions = JSON.parse(ev.missions || '[]');
    const rows = (await pool.query('SELECT c.name_lc, c.at, u.uid, u.name FROM event_claims c JOIN users u ON u.name_lc=c.name_lc WHERE c.event_id=$1 ORDER BY c.at ASC', [id])).rows;
    const prog = (await pool.query('SELECT name_lc, idx, done FROM event_missions WHERE event_id=$1', [id])).rows;
    h.send(res, 200, { missions, list: rows.map(r => ({ uid: String(r.uid || 0).padStart(8, '0'), n: r.name, at: Number(r.at), done: missions.map((_, i) => !!prog.find(x => x.name_lc === r.name_lc && x.idx === i && x.done)) })) }); return true;
  }
  if (p === '/api/rewards/event/mission') {
    const id = parseInt(b.id, 10) || 0, idx = Math.floor(Number(b.idx));
    const ev = (await pool.query('SELECT missions FROM events WHERE id=$1', [id])).rows[0];
    const t = await targets(pool, b);
    if (!ev || !t || t.length !== 1) { h.send(res, 400, { err: 'Evento o jugador no válido.' }); return true; }
    if (!(idx >= 0 && idx < JSON.parse(ev.missions || '[]').length)) { h.send(res, 400, { err: 'Misión no válida.' }); return true; }
    await pool.query('INSERT INTO event_missions (event_id, name_lc, idx, done) VALUES ($1,$2,$3,$4) ON CONFLICT (event_id, name_lc, idx) DO UPDATE SET done=EXCLUDED.done', [id, t[0].name_lc, idx, !!b.done]);
    h.send(res, 200, { ok: true }); return true;
  }
  if (p === '/api/rewards/event/end') { await pool.query('UPDATE events SET ends=$2 WHERE id=$1', [parseInt(b.id, 10) || 0, Date.now()]); h.send(res, 200, { ok: true }); return true; }
  if (p === '/api/rewards/event/delete') { await pool.query('UPDATE events SET deleted=TRUE WHERE id=$1', [parseInt(b.id, 10) || 0]); h.send(res, 200, { ok: true }); return true; }

  if (p === '/api/rewards/ban' || p === '/api/rewards/unban') {
    const t = await targets(pool, b);
    if (!t) { h.send(res, 400, { err: 'Destino no válido.' }); return true; }
    if (!t.length) { h.send(res, 404, { err: 'Nadie coincide con ese destino.' }); return true; }
    if (t.length !== 1) { h.send(res, 400, { err: 'El baneo es para una sola cuenta.' }); return true; }
    if (OWNERS.includes(t[0].name_lc)) { h.send(res, 400, { err: 'No puedes banear una cuenta de dueño.' }); return true; }
    if (p === '/api/rewards/unban') {
      await pool.query('UPDATE users SET ban_until=0, ban_reason=\'\' WHERE name_lc=$1', [t[0].name_lc]);
      h.send(res, 200, { ok: true }); return true;
    }
    const reason = String(b.reason || '').trim();
    if (reason.length < 5 || reason.length > 200) { h.send(res, 400, { err: 'El motivo es obligatorio (de 5 a 200 caracteres).' }); return true; }
    let until;
    if (b.unit === 'permanent') until = PERM;
    else {
      const amount = Math.floor(Number(b.amount) || 0);
      if (!UNIT[b.unit] || amount < 1 || amount > 100000) { h.send(res, 400, { err: 'Indica la duración del baneo.' }); return true; }
      until = Date.now() + amount * UNIT[b.unit];
    }
    await pool.query('UPDATE users SET ban_until=$2, ban_reason=$3 WHERE name_lc=$1', [t[0].name_lc, until, reason]);
    h.send(res, 200, { ok: true, perm: until >= PERM, until: until >= PERM ? 0 : until }); return true;
  }
  if (p === '/api/rewards/bans') {
    const q = await pool.query('SELECT uid, name, ban_until, ban_reason FROM users WHERE ban_until > $1 ORDER BY ban_until DESC LIMIT 100', [Date.now()]);
    h.send(res, 200, { list: q.rows.map(r => ({ uid: String(r.uid || 0).padStart(8, '0'), n: r.name, perm: Number(r.ban_until) >= PERM, until: Number(r.ban_until) >= PERM ? 0 : Number(r.ban_until), reason: r.ban_reason })) }); return true;
  }
  h.send(res, 404, { err: 'Ruta no encontrada.' }); return true;
}

module.exports = { init, route, banInfo, PERM };
        
