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
    const uidNum = /^\d{1,8}$/.test(q) ? parseInt(q, 10) : -1;
    const rows = (await pool.query(
      `SELECT uid, name, email, kills, bw, coins, gems, items, verified_grant FROM users
       WHERE $1 = '' OR uid = $2 OR name_lc LIKE $3 OR email LIKE $3
       ORDER BY uid ASC LIMIT $4 OFFSET $5`,
      [q, uidNum, '%' + q + '%', limit, offset])).rows;
    h.send(res, 200, { list: rows.map(r => ({ uid: String(r.uid || 0).padStart(8, '0'), n: r.name, email: r.email || '', kills: Number(r.kills) || 0, bw: Number(r.bw) || 0, coins: Number(r.coins) || 0, gems: Number(r.gems) || 0, items: JSON.parse(r.items || '[]'), verified: OWNERS.includes(String(r.name).toLowerCase()) || !!r.verified_grant })) });
    return true;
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
  
