'use strict';
// Copia completa del progreso de cada cuenta (todas las claves sda3* del juego),
// guardada en la base para que no se pierda al reinstalar o cambiar de dispositivo.
// El token de sesión y los pendientes de estadísticas NO se guardan.
const MAX_BYTES = 3 * 1024 * 1024;

// Lee el cuerpo JSON completo hasta MAX_BYTES. Si es más grande, responde 413 sin cortar la conexión.
function readLarge(req) {
  return new Promise((ok) => {
    const chunks = []; let size = 0, big = false;
    req.on('data', (c) => { size += c.length; if (size > MAX_BYTES) big = true; else chunks.push(c); });
    req.on('end', () => {
      if (big) return ok({ __big: true });
      try { ok(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { ok({}); }
    });
    req.on('error', () => ok({}));
  });
}

async function initSaves(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS user_saves (
    name_lc TEXT PRIMARY KEY, blob TEXT NOT NULL, updated BIGINT NOT NULL)`);
}

function clean(blobText) {
  // quita credenciales y pendientes del caché de cuentas antes de guardar
  const o = JSON.parse(blobText);
  if (o && typeof o === 'object' && typeof o.sda3_accts === 'string') {
    try {
      const acc = JSON.parse(o.sda3_accts);
      for (const k in (acc.users || {})) { delete acc.users[k].tok; delete acc.users[k].pd; }
      o.sda3_accts = JSON.stringify(acc);
    } catch (e) { /* si no es JSON válido, se guarda tal cual */ }
  }
  for (const k of Object.keys(o)) if (!/^sda3/.test(k)) delete o[k];
  return JSON.stringify(o);
}

// Devuelve true si la petición era de /api/save o /api/load (ya respondida).
async function route(url, req, res, pool, h) {
  if (url.pathname !== '/api/save' && url.pathname !== '/api/load') return false;
  // /api/save puede pesar hasta MAX_BYTES; h.readBody solo admite 8 KB, así que se lee aparte
  const b = url.pathname === '/api/save' ? await readLarge(req) : await h.readBody(req);
  if (b.__big) { h.send(res, 413, { err: 'El progreso es demasiado grande.' }); return true; }
  const q = await pool.query('SELECT name_lc FROM users WHERE token=$1', [String(b.token || '')]);
  if (!q.rows.length) { h.send(res, 401, { err: 'Sesión caducada: vuelve a iniciar sesión.' }); return true; }
  const who = q.rows[0].name_lc;

  if (url.pathname === '/api/load') {
    const s = await pool.query('SELECT blob, updated FROM user_saves WHERE name_lc=$1', [who]);
    if (!s.rows.length) h.send(res, 200, { blob: null, updated: 0 });
    else h.send(res, 200, { blob: s.rows[0].blob, updated: Number(s.rows[0].updated) });
    return true;
  }

  // /api/save: el cliente envía { token, blob } donde blob es el JSON de sda3*
  if (typeof b.blob !== 'string' || !b.blob) { h.send(res, 400, { err: 'Falta el progreso a guardar.' }); return true; }
  if (Buffer.byteLength(b.blob) > MAX_BYTES) { h.send(res, 413, { err: 'El progreso es demasiado grande.' }); return true; }
  let body;
  try { body = clean(b.blob); } catch (e) { h.send(res, 400, { err: 'Progreso no válido.' }); return true; }
  const now = Date.now();
  await pool.query(
    `INSERT INTO user_saves (name_lc, blob, updated) VALUES ($1,$2,$3)
     ON CONFLICT (name_lc) DO UPDATE SET blob=EXCLUDED.blob, updated=EXCLUDED.updated`,
    [who, body, now]);
  h.send(res, 200, { ok: true, updated: now });
  return true;
}

module.exports = { initSaves, route };
