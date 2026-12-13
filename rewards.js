'use strict';
// Premios del dueño: monedas, diamantes, verificación, objetos (personajes, ropa, skins).
// Solo entran las cuentas que estén en OWNER_NAMES. Cada premio queda registrado y se puede deshacer.
// Rutas (POST, con { token, ... }):
//   /api/rewards/grant  { scope: "uid"|"email"|"name"|"all"|"top", value, topN, reward:{coins,gems,verified,items[]}, reason }
//   /api/rewards/undo   { id }
//   /api/rewards/list   {}
let OWNERS = [];
const MAX_TARGETS = 5000;
const ITEM_RE = /^[a-z0-9_-]{1,40}$/i;

async function init(pool, owners) {
  OWNERS = owners || [];
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS coins BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS gems BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS verified_grant BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS items TEXT NOT NULL DEFAULT '[]',
    ADD COLUMN IF NOT EXISTS unseen_grants INT NOT NULL DEFAULT 0`);
  await pool.query(`CREATE TABLE IF NOT EXISTS grants (
    id SERIAL PRIMARY KEY, by_name TEXT NOT NULL, kind TEXT NOT NULL, target TEXT NOT NULL,
    reward TEXT NOT NULL, reason TEXT NOT NULL, created BIGINT NOT NULL, count INT NOT NULL, undone BOOLEAN NOT NULL DEFAULT FALSE)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS grant_deltas (
    grant_id INT NOT NULL, name_lc TEXT NOT NULL, coins BIGINT NOT NULL, gems BIGINT NOT NULL,
    items_added TEXT NOT NULL, verified_set BOOLEAN NOT NULL)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS account_notes (
    name_lc TEXT PRIMARY KEY, note TEXT NOT NULL DEFAULT '', updated BIGINT NOT NULL DEFAULT 0)`);
}

function clampInt(v) { const n = Math.floor(Number(v) || 0); return n < 0 ? 0 : Math.min(n, 1e9); }

async function targets(pool, b) {
  const s = b.scope;
  if (s === 'uid') {
    const id = parseInt(String(b.value || '').replace(/\D/g, ''), 10) || 0;
    return (await pool.query('SELECT name_lc, items, verified_grant FROM users WHERE uid=$1', [id])).rows;
  }
  if (s === 'email') return (await pool.query('SELECT name_lc, items, verified_grant FROM users WHERE email=$1', [String(b.value || '').trim().toLowerCase()])).rows;
  if (s === 'name') return (await pool.query('SELECT name_lc, items, verified_grant FROM users WHERE name_lc=$1', [String(b.value || '').trim().toLowerCase()])).rows;
  if (s === 'all') return (await pool.query('SELECT name_lc, items, verified_grant FROM users LIMIT $1', [MAX_TARGETS + 1])).rows;
  if (s === 'top') {
    const n = Math.min(10, Math.max(1, Math.floor(Number(b.topN) || 10)));
    return (await pool.query('SELECT name_lc, items, verified_grant FROM users WHERE kills >= 100000 ORDER BY (kills + 10*bw + 2*hs) DESC, name_lc ASC LIMIT $1', [n])).rows;
  }
  return null;
}

function wb_row(r) { return r && r.ban_until !== undefined ? r : {}; }
async function route(url, req, res, pool, h) {
  if (url.pathname === '/api/wallet' || url.pathname === '/api/wallet/seen') {
    const wb = await h.readBody(req);
    const w = await pool.query('SELECT name_lc, coins, gems, items, verified_grant, unseen_grants, ban_until, ban_reason FROM users WHERE token=$1', [String(wb.token || '')]);
    if (!w.rows.length) { h.send(res, 401, { err: 'Sesión no válida.' }); return true; }
    const r = w.rows[0];
    const bi = require('./events').banInfo(wb_row(r));
    if (bi) { h.send(res, 200, bi); return true; }
    if (url.pathname === '/api/wallet/seen') { await pool.query('UPDATE users SET unseen_grants=0 WHERE name_lc=$1', [r.name_lc]); h.send(res, 200, { ok: true }); return true; }
    // Últimos premios de la cuenta (no deshechos) con el mensaje del administrador,
    // para que el correo muestre qué llegó y por qué.
    const gq = await pool.query(
      `SELECT g.reason, g.created, d.coins, d.gems, d.items_added, d.verified_set
         FROM grant_deltas d JOIN grants g ON g.id = d.grant_id
        WHERE d.name_lc = $1 AND g.undone = FALSE
        ORDER BY g.created DESC LIMIT 20`, [r.name_lc]);
    const grants = gq.rows.map(x => ({
      reason: x.reason, t: Number(x.created) || 0,
      coins: Number(x.coins) || 0, gems: Number(x.gems) || 0,
      items: JSON.parse(x.items_added || '[]'), verified: !!x.verified_set,
    }));
    h.send(res, 200, { coins: Number(r.coins) || 0, gems: Number(r.gems) || 0, items: JSON.parse(r.items || '[]'), verified: OWNERS.includes(r.name_lc) || !!r.verified_grant, unseen: Number(r.unseen_grants) || 0, grants });
    return true;
  }
  if (!url.pathname.startsWith('/api/rewards/')) return false;
  const b = await h.readBody(req);
  const me = await pool.query('SELECT name_lc FROM users WHERE token=$1', [String(b.token || '')]);
  if (!me.rows.length) { h.send(res, 401, { err: 'Sesión no válida. Inicia sesión de nuevo.' }); return true; }
  const by = me.rows[0].name_lc;
  if (!OWNERS.includes(by)) { h.send(res, 403, { err: 'Solo el dueño puede usar esta herramienta.' }); return true; }

  if (url.pathname === '/api/rewards/accounts') {
    const q = String(b.q || '').trim().toLowerCase().replace(/[%_]/g, '');
    const limit = Math.min(200, Math.max(1, Math.floor(Number(b.limit) || 100)));
    const offset = Math.max(0, Math.floor(Number(b.offset) || 0));
    const has = (v) => v !== undefined && v !== null && String(v).trim() !== '';
    const conds = [], params = [];
    if (q) {
      const uidNum = /^\d{1,8}$/.test(q) ? parseInt(q, 10) : -1;
      params.push(uidNum); const iUid = params.length;
      params.push('%' + q + '%'); const iLike = params.length;
      conds.push(`(uid = $${iUid} OR name_lc LIKE $${iLike} OR email LIKE $${iLike})`);
    }
    // Búsqueda avanzada (todos los filtros son opcionales)
    if (has(b.minKills)) { params.push(Math.max(0, Math.floor(Number(b.minKills)) || 0)); conds.push(`kills >= $${params.length}`); }
    if (has(b.maxKills)) { params.push(Math.max(0, Math.floor(Number(b.maxKills)) || 0)); conds.push(`kills <= $${params.length}`); }
    const toMs = (v) => { const t = Date.parse(String(v)); return Number.isFinite(t) ? t : null; };
    if (has(b.createdFrom) && toMs(b.createdFrom) !== null) { params.push(toMs(b.createdFrom)); conds.push(`created >= $${params.length}`); }
    if (has(b.createdTo) && toMs(b.createdTo) !== null) { params.push(toMs(b.createdTo) + 86400000); conds.push(`created < $${params.length}`); }
    if (b.email === 'yes') conds.push(`email IS NOT NULL AND email <> ''`);
    if (b.email === 'no') conds.push(`(email IS NULL OR email = '')`);
    if (b.verified === 'yes') conds.push('verified_grant = TRUE');
    if (b.verified === 'no') conds.push('verified_grant = FALSE');
    if (b.banned === 'yes' || b.banned === 'no') {
      params.push(Date.now());
      conds.push(b.banned === 'yes' ? `ban_until > $${params.length}` : `ban_until <= $${params.length}`);
    }
    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
    params.push(limit, offset);
    const rows = (await pool.query(
      `SELECT uid, name, email, kills, bw, coins, gems, items, verified_grant, created, ban_until FROM users ${where}
       ORDER BY uid ASC LIMIT $${params.length - 1} OFFSET $${params.length}`, params)).rows;
    const now = Date.now();
    h.send(res, 200, { list: rows.map(r => ({ uid: String(r.uid || 0).padStart(8, '0'), n: r.name, email: r.email || '', kills: Number(r.kills) || 0, bw: Number(r.bw) || 0, coins: Number(r.coins) || 0, gems: Number(r.gems) || 0, items: JSON.parse(r.items || '[]'), verified: OWNERS.includes(String(r.name).toLowerCase()) || !!r.verified_grant, created: Number(r.created) || 0, banned: Number(r.ban_until) > now })) });
    return true;
  }

  // Historial de premios de una cuenta (incluye los deshechos, marcados)
  if (url.pathname === '/api/rewards/account/grants') {
    const uid = parseInt(String(b.uid || '').replace(/\D/g, ''), 10) || 0;
    const nm = String(b.name || '').trim().toLowerCase();
    const t = uid
      ? await pool.query('SELECT name_lc, name FROM users WHERE uid=$1', [uid])
      : await pool.query('SELECT name_lc, name FROM users WHERE name_lc=$1', [nm]);
    if (!t.rows.length) { h.send(res, 404, { err: 'Jugador no encontrado.' }); return true; }
    const q = await pool.query(`SELECT g.id, g.by_name, g.reason, g.created, g.undone, d.coins, d.gems, d.items_added, d.verified_set
      FROM grant_deltas d JOIN grants g ON g.id = d.grant_id WHERE d.name_lc = $1 ORDER BY g.created DESC LIMIT 100`, [t.rows[0].name_lc]);
    h.send(res, 200, { name: t.rows[0].name, list: q.rows.map(r => ({ id: Number(r.id), by: r.by_name, reason: r.reason, t: Number(r.created) || 0, undone: !!r.undone, coins: Number(r.coins) || 0, gems: Number(r.gems) || 0, items: JSON.parse(r.items_added || '[]'), verified: !!r.verified_set })) });
    return true;
  }

  // Silenciar / quitar silencio del chat (máximo 30 días)
  if (url.pathname === '/api/rewards/chat/mute' || url.pathname === '/api/rewards/chat/unmute') {
    const t = await targets(pool, b);
    if (!t) { h.send(res, 400, { err: 'Destino no válido.' }); return true; }
    if (!t.length) { h.send(res, 404, { err: 'Nadie coincide con ese destino.' }); return true; }
    if (t.length !== 1) { h.send(res, 400, { err: 'El silencio es para una sola cuenta.' }); return true; }
    if (OWNERS.includes(t[0].name_lc)) { h.send(res, 400, { err: 'No puedes silenciar una cuenta de dueño.' }); return true; }
    if (url.pathname === '/api/rewards/chat/unmute') {
      await pool.query('UPDATE users SET chat_mute_until=0 WHERE name_lc=$1', [t[0].name_lc]);
      h.send(res, 200, { ok: true }); return true;
    }
    const UNIT = { minutes: 60000, hours: 3600000, days: 86400000 };
    const amount = Math.floor(Number(b.amount) || 0);
    if (!UNIT[b.unit] || amount < 1 || amount * UNIT[b.unit] > 30 * 86400000) { h.send(res, 400, { err: 'Duración no válida (máximo 30 días).' }); return true; }
    const until = Date.now() + amount * UNIT[b.unit];
    await pool.query('UPDATE users SET chat_mute_until=$2 WHERE name_lc=$1', [t[0].name_lc, until]);
    h.send(res, 200, { ok: true, until }); return true;
  }

  // Notas internas por cuenta (solo el dueño las ve)
  if (url.pathname === '/api/rewards/note/get' || url.pathname === '/api/rewards/note/set') {
    const uid = parseInt(String(b.uid || '').replace(/\D/g, ''), 10) || 0;
    const t = await pool.query('SELECT name_lc, name FROM users WHERE uid=$1', [uid]);
    if (!t.rows.length) { h.send(res, 404, { err: 'Jugador no encontrado.' }); return true; }
    const lc = t.rows[0].name_lc;
    if (url.pathname === '/api/rewards/note/get') {
      const n = await pool.query('SELECT note, updated FROM account_notes WHERE name_lc=$1', [lc]);
      h.send(res, 200, { note: n.rows[0] ? n.rows[0].note : '', updated: n.rows[0] ? Number(n.rows[0].updated) : 0 }); return true;
    }
    const note = String(b.note || '').slice(0, 1000);
    await pool.query(`INSERT INTO account_notes (name_lc, note, updated) VALUES ($1,$2,$3)
      ON CONFLICT (name_lc) DO UPDATE SET note = EXCLUDED.note, updated = EXCLUDED.updated`, [lc, note, Date.now()]);
    h.send(res, 200, { ok: true }); return true;
  }

  // Cerrar la sesión de una cuenta en todos sus dispositivos (sin banearla)
  if (url.pathname === '/api/rewards/session/kick') {
    const uid = parseInt(String(b.uid || '').replace(/\D/g, ''), 10) || 0;
    const t = await pool.query('SELECT name_lc FROM users WHERE uid=$1', [uid]);
    if (!t.rows.length) { h.send(res, 404, { err: 'Jugador no encontrado.' }); return true; }
    await pool.query('UPDATE users SET token=NULL WHERE name_lc=$1', [t.rows[0].name_lc]);
    h.send(res, 200, { ok: true }); return true;
  }

  // Auditoría: premios que fueron deshechos
  if (url.pathname === '/api/rewards/undone') {
    const q = await pool.query(`SELECT id, by_name, reason, created, count, reward FROM grants WHERE undone = TRUE ORDER BY id DESC LIMIT 100`);
    h.send(res, 200, { list: q.rows.map(r => ({ id: Number(r.id), by: r.by_name, reason: r.reason, t: Number(r.created) || 0, count: Number(r.count) || 0, reward: JSON.parse(r.reward || '{}') })) }); return true;
  }

  // Cuentas que más premios han recibido (premios vigentes)
  if (url.pathname === '/api/rewards/top-rewards') {
    const q = await pool.query(`SELECT u.uid, u.name, COUNT(*) AS premios, COALESCE(SUM(d.coins),0) AS monedas, COALESCE(SUM(d.gems),0) AS gemas
      FROM grant_deltas d JOIN users u ON u.name_lc = d.name_lc JOIN grants g ON g.id = d.grant_id
      WHERE g.undone = FALSE GROUP BY u.uid, u.name ORDER BY premios DESC, monedas DESC LIMIT 50`);
    h.send(res, 200, { list: q.rows.map(r => ({ uid: String(r.uid || 0).padStart(8, '0'), n: r.name, premios: Number(r.premios), monedas: Number(r.monedas), gemas: Number(r.gemas) })) }); return true;
  }

  if (url.pathname === '/api/rewards/list') {
    const q = await pool.query('SELECT id, by_name, kind, target, reward, reason, created, count, undone FROM grants ORDER BY id DESC LIMIT 50');
    h.send(res, 200, { list: q.rows }); return true;
  }

  if (url.pathname === '/api/rewards/grant') {
    const reason = String(b.reason || '').trim();
    if (reason.length < 5 || reason.length > 200) { h.send(res, 400, { err: 'El motivo es obligatorio (de 5 a 200 caracteres).' }); return true; }
    const rw = b.reward || {};
    const coins = clampInt(rw.coins), gems = clampInt(rw.gems), verified = !!rw.verified;
    const items = [...new Set((Array.isArray(rw.items) ? rw.items : []).map(x => String(x).trim()).filter(x => ITEM_RE.test(x)))];
    if (!coins && !gems && !verified && !items.length) { h.send(res, 400, { err: 'Indica al menos un premio.' }); return true; }
    const rows = await targets(pool, b);
    if (!rows) { h.send(res, 400, { err: 'Destino no válido.' }); return true; }
    if (!rows.length) { h.send(res, 404, { err: 'Nadie coincide con ese destino.' }); return true; }
    if (rows.length > MAX_TARGETS) { h.send(res, 400, { err: 'Demasiadas cuentas; usa un destino más pequeño.' }); return true; }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const target = b.scope === 'top' ? 'top ' + (b.topN || 10) : String(b.scope) + ':' + String(b.value || '');
      const g = await client.query(
        'INSERT INTO grants (by_name, kind, target, reward, reason, created, count) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id',
        [by, b.scope, target, JSON.stringify({ coins, gems, verified, items }), reason, Date.now(), rows.length]);
      const gid = g.rows[0].id;
      for (const r of rows) {
        const prev = JSON.parse(r.items || '[]');
        const added = items.filter(x => !prev.includes(x));
        const verifiedSet = verified && !r.verified_grant;
        await client.query(
          'UPDATE users SET coins = coins + $2, gems = gems + $3, items = $4, verified_grant = verified_grant OR $5, unseen_grants = unseen_grants + 1 WHERE name_lc = $1',
          [r.name_lc, coins, gems, JSON.stringify([...prev, ...added]), verified]);
        await client.query(
          'INSERT INTO grant_deltas (grant_id, name_lc, coins, gems, items_added, verified_set) VALUES ($1,$2,$3,$4,$5,$6)',
          [gid, r.name_lc, coins, gems, JSON.stringify(added), verifiedSet]);
      }
      await client.query('COMMIT');
      h.send(res, 200, { ok: true, id: gid, count: rows.length });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      h.send(res, 500, { err: 'No se pudo aplicar el premio. Nada se cambió.' });
    } finally { client.release(); }
    return true;
  }

  if (url.pathname === '/api/rewards/undo') {
    const id = parseInt(b.id, 10) || 0;
    const g = await pool.query('SELECT * FROM grants WHERE id=$1', [id]);
    if (!g.rows.length) { h.send(res, 404, { err: 'Premio no encontrado.' }); return true; }
    if (g.rows[0].undone) { h.send(res, 400, { err: 'Ese premio ya fue deshecho.' }); return true; }
    const d = await pool.query('SELECT * FROM grant_deltas WHERE grant_id=$1', [id]);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const x of d.rows) {
        const u = (await client.query('SELECT items FROM users WHERE name_lc=$1', [x.name_lc])).rows[0];
        if (!u) continue;
        const added = JSON.parse(x.items_added || '[]');
        const items = JSON.parse(u.items || '[]').filter(i => !added.includes(i));
        await client.query(
          'UPDATE users SET coins = GREATEST(0, coins - $2), gems = GREATEST(0, gems - $3), items = $4, verified_grant = CASE WHEN $5 THEN FALSE ELSE verified_grant END WHERE name_lc=$1',
          [x.name_lc, x.coins, x.gems, JSON.stringify(items), x.verified_set]);
      }
      await client.query('UPDATE grants SET undone=TRUE WHERE id=$1', [id]);
      await client.query('COMMIT');
      h.send(res, 200, { ok: true, id });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      h.send(res, 500, { err: 'No se pudo deshacer. Nada se cambió.' });
    } finally { client.release(); }
    return true;
  }

  h.send(res, 404, { err: 'Ruta no encontrada.' }); return true;
}

module.exports = { init, route, targets };
  
