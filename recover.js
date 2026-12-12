// Correo al registrarse, código de recuperación de 6 dígitos (15 min, un solo uso) y cambio de contraseña.
// Envío por Gmail: variables GMAIL_USER y GMAIL_APP_PASSWORD (contraseña de aplicación de Google).
const crypto = require('crypto');
const nodemailer = require('nodemailer');
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const CODE_TTL = 15 * 60 * 1000, RESEND_WAIT = 60 * 1000, MAX_TRIES = 5;
let sender = null; // se puede cambiar en pruebas con _setSender

function _setSender(fn) { sender = fn; }

// Render bloquea el SMTP saliente (Gmail por nodemailer da "Connection timeout"),
// así que el correo se envía por la API de Resend (HTTPS). Variables: RESEND_API_KEY y,
// opcional, RESEND_FROM (remitente verificado). Sin RESEND_FROM se usa el remitente de prueba de Resend.
async function sendMail(to, subject, text) {
  if (sender) return sender(to, subject, text);
  // Google Apps Script (gratis, sin dominio ni teléfono): manda el correo desde una cuenta de Gmail.
  const gsUrl = process.env.APPS_SCRIPT_URL;
  if (gsUrl) {
    const r = await fetch(gsUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ secret: process.env.APPS_SCRIPT_SECRET || '', to, subject, text }),
      signal: AbortSignal.timeout(25000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.ok === false) throw new Error('Apps Script ' + r.status + ': ' + (j.err || 'sin respuesta válida'));
    return;
  }
  const apiKey = process.env.RESEND_API_KEY;
  if (apiKey) {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: process.env.RESEND_FROM || 'CLONE XIT <onboarding@resend.dev>', to: [to], subject, text }),
      signal: AbortSignal.timeout(20000),
    });
    if (!r.ok) throw new Error('Resend ' + r.status + ': ' + (await r.text()).slice(0, 200));
    return;
  }
  // Respaldo por Gmail (no funciona desde Render mientras bloquee SMTP).
  const user = process.env.GMAIL_USER, pass = process.env.GMAIL_APP_PASSWORD;
  if (!user || !pass) throw Object.assign(new Error('Correo no configurado'), { status: 503 });
  const t = nodemailer.createTransport({ service: 'gmail', auth: { user, pass } });
  await t.sendMail({ from: `CLONE XIT <${user}>`, to, subject, text });
}

// Clave secreta del servidor para firmar los códigos (HMAC). Defínela en Render como RECOVER_SECRET.
const RECOVER_KEY = process.env.RECOVER_SECRET || crypto.randomBytes(32).toString('hex');
if (!process.env.RECOVER_SECRET) console.warn('RECOVER_SECRET no definida: se usa una clave temporal; los códigos pendientes se invalidan al reiniciar.');
const codeHash = (email, code) => crypto.createHmac('sha256', RECOVER_KEY).update(email + ':' + code).digest('hex');

async function initRecover(pool) {
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT');
  await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS users_email_uq ON users(email) WHERE email IS NOT NULL');
  await pool.query(`CREATE TABLE IF NOT EXISTS recover_codes (
    email TEXT PRIMARY KEY, code_hash TEXT NOT NULL, expires BIGINT NOT NULL,
    attempts INT NOT NULL DEFAULT 0, created BIGINT NOT NULL)`);
}

function validPw(pw) {
  if (pw.length < 8 || pw.length > 32) return 'La contraseña debe tener de 8 a 32 caracteres.';
  if (!/[A-Za-z]/.test(pw) || !/[0-9]/.test(pw)) return 'La contraseña debe tener al menos una letra y un número.';
  return null;
}

// Devuelve true si atendió la ruta.
async function route(url, req, res, pool, h) {
  const p = url.pathname;
  if (!['/api/email/set', '/api/recover/request', '/api/recover/confirm'].includes(p)) return false;
  const b = await h.readBody(req);
  const fail = (code, err) => { h.send(res, code, { err }); return true; };

  if (p === '/api/email/set') {
    const me = await pool.query('SELECT name_lc FROM users WHERE token=$1', [String(b.token || '')]);
    if (!me.rows.length) return fail(401, 'Sesión no válida.');
    const email = String(b.email || '').trim().toLowerCase();
    if (!EMAIL_RE.test(email)) return fail(400, 'Introduce un correo válido.');
    const taken = await pool.query('SELECT 1 FROM users WHERE email=$1 AND name_lc<>$2', [email, me.rows[0].name_lc]);
    if (taken.rows.length) return fail(409, 'Ese correo ya está registrado.');
    // Solo se puede vincular una vez: la condición "email IS NULL" lo garantiza aunque haya peticiones simultáneas.
    const set = await pool.query('UPDATE users SET email=$1 WHERE name_lc=$2 AND email IS NULL RETURNING 1', [email, me.rows[0].name_lc]);
    if (!set.rows.length) return fail(409, 'Tu cuenta ya tiene un correo vinculado.');
    h.send(res, 200, { ok: true }); return true;
  }

  const email = String(b.email || '').trim().toLowerCase();
  if (!EMAIL_RE.test(email)) return fail(400, 'Introduce un correo válido.');

  if (p === '/api/recover/request') {
    const u = await pool.query('SELECT name_lc FROM users WHERE email=$1', [email]);
    if (!u.rows.length) return fail(404, 'Ese correo no está registrado.');
    const prev = await pool.query('SELECT created FROM recover_codes WHERE email=$1', [email]);
    if (prev.rows.length && Date.now() - Number(prev.rows[0].created) < RESEND_WAIT)
      return fail(429, 'Espera un minuto antes de pedir otro código.');
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    const now = Date.now();
    // Sin correo configurado no hay nada que enviar: se avisa de inmediato.
    if (!sender && !process.env.APPS_SCRIPT_URL && !process.env.RESEND_API_KEY && (!process.env.GMAIL_USER || !process.env.GMAIL_APP_PASSWORD))
      return fail(503, 'Correo no configurado');
    await pool.query(`INSERT INTO recover_codes (email, code_hash, expires, attempts, created) VALUES ($1,$2,$3,0,$4)
      ON CONFLICT (email) DO UPDATE SET code_hash=EXCLUDED.code_hash, expires=EXCLUDED.expires, attempts=0, created=EXCLUDED.created`,
      [email, codeHash(email, code), now + CODE_TTL, now]);
    // Se responde al instante y el correo sale en segundo plano: el juego ya no espera al servidor de Gmail.
    sendMail(email, '🔐 Restablecimiento de contraseña – CLONE XIT',
      'Hola, superviviente:\n\n' +
      'Hemos recibido una solicitud para restablecer la contraseña de tu cuenta de CLONE XIT.\n' +
      'Para continuar con el proceso, utiliza el siguiente código de verificación:\n\n' +
      '🔴 ' + code + '\n\n' +
      'Este código es personal y temporal (vence en 15 minutos). No lo compartas con nadie.\n' +
      'Si tú solicitaste este cambio, introduce el código en la pantalla de recuperación de CLONE XIT y sigue las instrucciones para crear una nueva contraseña.\n\n' +
      '¿No solicitaste este cambio?\nIgnora este correo y tu contraseña actual seguirá siendo la misma.\n\n' +
      'Gracias por formar parte de nuestra comunidad.\nCLONE XIT\nSobrevive. Lucha.\n\n' +
      'Te envía este correo el creador. ⚙️🔐')
      .catch((e) => console.error('[recuperar] no se pudo enviar el correo:', e.message));
    h.send(res, 200, { ok: true, minutes: 15 }); return true;
  }

  // /api/recover/confirm
  const code = String(b.code || '').replace(/\D/g, ''), pw = String(b.pw || '');
  const row = (await pool.query('SELECT * FROM recover_codes WHERE email=$1', [email])).rows[0];
  if (!row) return fail(400, 'Código inválido o ya usado. Pide uno nuevo.');
  if (Number(row.expires) < Date.now()) { await pool.query('DELETE FROM recover_codes WHERE email=$1', [email]); return fail(400, 'El código expiró. Pide uno nuevo.'); }
  if (row.attempts >= MAX_TRIES) return fail(429, 'Demasiados intentos. Pide un código nuevo.');
  const a = Buffer.from(row.code_hash), c = Buffer.from(codeHash(email, code));
  if (a.length !== c.length || !crypto.timingSafeEqual(a, c)) {
    await pool.query('UPDATE recover_codes SET attempts=attempts+1 WHERE email=$1', [email]);
    return fail(400, 'Código incorrecto.');
  }
  const bad = validPw(pw); if (bad) return fail(400, bad);
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pw, salt, 32).toString('hex');
  // Un solo uso: se borra el código antes de cambiar la contraseña.
  const del = await pool.query('DELETE FROM recover_codes WHERE email=$1 RETURNING 1', [email]);
  if (!del.rows.length) return fail(400, 'Código inválido o ya usado. Pide uno nuevo.');
  const u = await pool.query('UPDATE users SET salt=$1, hash=$2 WHERE email=$3 RETURNING name, token, uid', [salt, hash, email]);
  h.send(res, 200, { ok: true, name: u.rows[0].name, token: u.rows[0].token }); return true;
}

module.exports = { initRecover, route, _setSender };
