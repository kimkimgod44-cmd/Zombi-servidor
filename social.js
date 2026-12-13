'use strict';
// Chat (lobby y amigos), mensajes del dueño para todos.
// Jugador: /api/chat/send, /api/chat/list, /api/announcements
// Dueño:   /api/rewards/message/create, /api/rewards/message/delete

const CHAT_MAX = 200;   // caracteres por mensaje
const CHAT_KEEP = 300;  // mensajes que se guardan por canal
const lastSent = new Map(); // name_lc -> última vez que escribió (anti-spam, en memoria)
let OWNERS = [];

async function init(pool, owners) {
  OWNERS = owners || [];
  await pool.query(`CREATE TABLE IF NOT EXISTS chat_msgs (
    id SERIAL PRIMARY KEY, channel TEXT NOT NULL, name_lc TEXT NOT NULL, name TEXT NOT NULL,
    text TEXT NOT NULL, created BIGINT NOT NULL)`);
  await pool.query('CREATE INDEX IF NOT EXISTS chat_msgs_ch ON chat_msgs (channel, id)');
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS chat_mute_until BIGINT NOT NULL DEFAULT 0');
  await pool.query(`CREATE TABLE IF NOT EXISTS announcements (
    id SERIAL PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
    created BIGINT NOT NULL, deleted BOOLEAN NOT NULL DEFAULT FALSE)`);
}

async function whoIs(pool, token) {
  const r = await pool.query('SELECT name, name_lc, ban_until, ban_reason, chat_mute_until FROM users WHERE token=$1', [String(token || '')]);
  return r.rows[0] || null;
}

async function route(url, req, res, pool, h) {
  const p = url.pathname;
  const known = ['/api/chat/send', '/api/chat/list', '/api/announcements', '/api/rewards/message/create', '/api/rewards/message/delete'];
  if (!known.includes(p)) return false;
  const b = await h.readBody(req);

  // Mensajes del dueño: se leen sin sesión para que cualquiera los vea en el juego.
  if (p === '/api/announcements') {
    const rows = (await pool.query('SELECT id, title, body, created FROM announcements WHERE NOT deleted ORDER BY id DESC LIMIT 30')).rows;
    h.send(res, 200, { list: rows.map(r => ({ id: Number(r.id), title: r.title, body: r.body, t: Number(r.created) })) });
    return true;
  }

  const me = await whoIs(pool, b.token);
  if (!me) { h.send(res, 401, { err: 'Sesión no válida.' }); return true; }
  const now = Date.now();

  if (p === '/api/rewards/message/create' || p === '/api/rewards/message/delete') {
    if (!OWNERS.includes(me.name_lc)) { h.send(res, 403, { err: 'Solo el dueño puede usar esto.' }); return true; }
    if (p === '/api/rewards/message/delete') {
      await pool.query('UPDATE announcements SET deleted=TRUE WHERE id=$1', [parseInt(b.id, 10) || 0]);
      h.send(res, 200, { ok: true }); return true;
    }
    const title = String(b.title || '').trim(), body = String(b.body || '').trim();
    if (title.length < 1 || title.length > 60) { h.send(res, 400, { err: 'El título es obligatorio (máximo 60 caracteres).' }); return true; }
    if (body.length > 400) { h.send(res, 400, { err: 'El mensaje es demasiado largo (máximo 400 caracteres).' }); return true; }
    const r = await pool.query('INSERT INTO announcements (title, body, created) VALUES ($1,$2,$3) RETURNING id', [title, body, now]);
    h.send(res, 200, { ok: true, id: Number(r.rows[0].id) }); return true;
  }

  const ban = require('./events').banInfo(me);
  if (p === '/api/chat/send') {
    if (ban) { h.send(res, 403, { err: 'Cuenta baneada: no puedes escribir en el chat.' }); return true; }
    if (Number(me.chat_mute_until) > now) { h.send(res, 403, { err: 'Estás silenciado en el chat hasta ' + new Date(Number(me.chat_mute_until)).toLocaleString('es') + '.' }); return true; }
    const ch = b.channel === 'friends' ? 'friends' : 'lobby';
    const text = String(b.text || '').replace(/\s+/g, ' ').trim();
    if (text.length < 1 || text.length > CHAT_MAX) { h.send(res, 400, { err: 'El mensaje debe tener de 1 a ' + CHAT_MAX + ' caracteres.' }); return true; }
    if (now - (lastSent.get(me.name_lc) || 0) < 1500) { h.send(res, 429, { err: 'Espera un momento antes de escribir otra vez.' }); return true; }
    lastSent.set(me.name_lc, now);
    await pool.query('INSERT INTO chat_msgs (channel, name_lc, name, text, created) VALUES ($1,$2,$3,$4,$5)', [ch, me.name_lc, me.name, text, now]);
    await pool.query('DELETE FROM chat_msgs WHERE channel=$1 AND id < (SELECT id FROM chat_msgs WHERE channel=$1 ORDER BY id DESC OFFSET $2 LIMIT 1)', [ch, CHAT_KEEP]);
    h.send(res, 200, { ok: true }); return true;
  }

  if (p === '/api/chat/list') {
    const ch = b.channel === 'friends' ? 'friends' : 'lobby';
    const after = Math.max(0, parseInt(b.after, 10) || 0);
    let rows;
    if (ch === 'lobby') {
      rows = (await pool.query('SELECT id, name, text, created FROM chat_msgs WHERE channel=$1 AND id>$2 ORDER BY id DESC LIMIT 60', ['lobby', after])).rows;
    } else {
      // Amigos: tus mensajes y los de tus amigos aceptados.
      rows = (await pool.query(`SELECT id, name, text, created FROM chat_msgs
        WHERE channel='friends' AND id>$2 AND (name_lc=$1 OR name_lc IN (
          SELECT CASE WHEN from_lc=$1 THEN to_lc ELSE from_lc END FROM friends
          WHERE status='accepted' AND (from_lc=$1 OR to_lc=$1)))
        ORDER BY id DESC LIMIT 60`, [me.name_lc, after])).rows;
    }
    h.send(res, 200, { list: rows.reverse().map(r => ({ id: Number(r.id), n: r.name, text: r.text, t: Number(r.created) })) });
    return true;
  }
  return false;
}

module.exports = { init, route };
