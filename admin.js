'use strict';
// Herramienta administrativa para corregir contadores de cuentas (p. ej. estadísticas de prueba).
// Seguridad:
//   - Requiere la variable de entorno ADMIN_TOKEN y la cabecera X-Admin-Token (comparación en tiempo constante).
//   - Solo modifica los contadores de la tabla users; no toca partidas ni ningún otro registro.
//   - Cada cambio queda en admin_adjustments (antes, después, motivo, fecha) dentro de la misma transacción.
// Uso:
//   POST /api/admin/adjust  { name|uid, field, mode: "set"|"add", value, reason }
//   GET  /api/admin/adjustments?name=yumi   (últimos 50 ajustes)
const crypto = require('crypto');

const FIELDS = ['kills', 'pts', 'rounds', 'games', 'best', 'bw'];
const MAX = 1e9;

function tokenOk(req) {
  const expected = process.env.ADMIN_TOKEN || '';
  const got = String(req.headers['x-admin-token'] || '');
  if (!expected || !got) return false;
  const a = Buffer.from(got), b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function initAdmin(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS admin_adjustments (
    id SERIAL PRIMARY KEY, name_lc TEXT NOT NULL, field TEXT NOT NULL, mode TEXT NOT NULL,
    before_val INT NOT NULL, after_val INT NOT NULL, reason TEXT NOT NULL, created BIGINT NOT NULL)`);
}

// Devuelve true si la petición era de la ruta admin (ya respondida).
async function route(url, req, res, pool, h) {
  if (!url.pathname.startsWith('/api/admin/')) return false;
  if (!process.env.ADMIN_TOKEN) { h.send(res, 503, { err: 'Herramienta admin desactivada: falta ADMIN_TOKEN en el servidor.' }); return true; }
  if (!tokenOk(req)) { h.send(res, 401, { err: 'Token de administrador incorrecto.' }); return true; }

  if (url.pathname === '/api/admin/adjustments' && req.method === 'GET') {
    const name = String(url.searchParams.get('name') || '').trim().toLowerCase();
    const q = await pool.query(
      'SELECT id, name_lc, field, mode, before_val, after_val, reason, created FROM admin_adjustments WHERE ($1 = \'\' OR name_lc = $1) ORDER BY id DESC LIMIT 50',
      [name]);
    h.send(res, 200, { list: q.rows });
    return true;
  }

  if (url.pathname === '/api/admin/adjust' && req.method === 'POST') {
    const b = await h.readBody(req);
    const field = String(b.field || '');
    const mode = String(b.mode || '');
    const reason = String(b.reason || '').trim();
    const value = Math.floor(Number(b.value));
    const name = String(b.name || '').trim().toLowerCase();
    const uid = Math.floor(Number(String(b.uid || '').replace(/\D/g, '')) || 0);

    if (!FIELDS.includes(field)) { h.send(res, 400, { err: 'Campo no válido. Usa: ' + FIELDS.join(', ') }); return true; }
    if (mode !== 'set' && mode !== 'add') { h.send(res, 400, { err: 'mode debe ser "set" (fijar) o "add" (sumar/restar).' }); return true; }
    if (!Number.isFinite(value)) { h.send(res, 400, { err: 'value debe ser un número entero.' }); return true; }
    if (mode === 'set' && (value < 0 || value > MAX)) { h.send(res, 400, { err: 'En "set" el valor debe estar entre 0 y 1,000,000,000.' }); return true; }
    if (mode === 'add' && Math.abs(value) > MAX) { h.send(res, 400, { err: 'En "add" el cambio es demasiado grande.' }); return true; }
    if (reason.length < 5 || reason.length > 200) { h.send(res, 400, { err: 'El motivo es obligatorio (de 5 a 200 caracteres).' }); return true; }
    if (!name && !uid) { h.send(res, 400, { err: 'Indica name o uid.' }); return true; }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const cur = await client.query(
        name ? 'SELECT * FROM users WHERE name_lc=$1 FOR UPDATE' : 'SELECT * FROM users WHERE uid=$1 FOR UPDATE',
        [name || uid]);
      if (!cur.rows.length) { await client.query('ROLLBACK'); h.send(res, 404, { err: 'Jugador no encontrado.' }); return true; }
      const row = cur.rows[0];
      const before = row[field] | 0;
      const raw = mode === 'set' ? value : before + value;
      const after = Math.max(0, Math.min(MAX, raw));
      // field viene de la lista blanca FIELDS, así que interpolarlo es seguro
      const upd = await client.query(`UPDATE users SET ${field}=$2 WHERE name_lc=$1 RETURNING *`, [row.name_lc, after]);
      const aud = await client.query(
        'INSERT INTO admin_adjustments (name_lc, field, mode, before_val, after_val, reason, created) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id',
        [row.name_lc, field, mode, before, after, reason, Date.now()]);
      await client.query('COMMIT');
      h.send(res, 200, { ok: true, audit: aud.rows[0].id, field, before, after, user: h.publicUser(upd.rows[0]) });
      return true;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  h.send(res, 404, { err: 'Ruta admin no encontrada.' });
  return true;
}

module.exports = { initAdmin, route };
