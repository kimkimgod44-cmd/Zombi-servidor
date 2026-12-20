const express = require('express');
const cors = require('cors');
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const nodemailer = require('nodemailer');
require('dotenv').config();

const app = express();
const server = http.createServer(app);
const port = process.env.PORT || 10000;

if (!process.env.JWT_SECRET) {
  console.warn('AVISO: JWT_SECRET no configurado. Define una clave propia en Render.');
}
const JWT_SECRET = process.env.JWT_SECRET || 'dead_horizon_jwt_default_secret_key_2026';

// URL pública de este servidor (Render) y URL del juego (para volver tras verificar)
const APP_URL = (process.env.APP_URL || `http://localhost:${port}`).replace(/\/$/, '');
const GAME_URL = (process.env.GAME_URL || APP_URL).replace(/\/$/, '');
const VERIFY_TTL_MS = 24 * 60 * 60 * 1000;   // el enlace caduca en 24 h
const RESEND_COOLDOWN_MS = 60 * 1000;        // no reenviar más de 1 vez por minuto

app.use(cors());
app.use(express.json({ limit: '5mb' })); // las partidas guardadas pueden pesar más de 100 KB

// ========================================================
// 1. BASE DE DATOS GLOBAL: NEON POSTGRESQL (Tablas y Rankings)
// ========================================================
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false
});

async function initDB() {
  if (!process.env.DATABASE_URL) {
    console.warn('AVISO: DATABASE_URL no configurado. Las cuentas no se pueden crear ni verificar.');
    return;
  }
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        email VARCHAR(255) UNIQUE NOT NULL,
        password_hash VARCHAR(255),
        username VARCHAR(100) NOT NULL,
        github_id VARCHAR(100),
        level INTEGER DEFAULT 1,
        kills INTEGER DEFAULT 0,
        verified BOOLEAN DEFAULT false,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      ALTER TABLE users ADD COLUMN IF NOT EXISTS verification_token_hash VARCHAR(64);
      ALTER TABLE users ADD COLUMN IF NOT EXISTS verification_expires_at TIMESTAMPTZ;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS verification_sent_at TIMESTAMPTZ;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS reset_token_hash VARCHAR(64);
      ALTER TABLE users ADD COLUMN IF NOT EXISTS reset_expires_at TIMESTAMPTZ;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS reset_sent_at TIMESTAMPTZ;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS player_id VARCHAR(20) UNIQUE;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS handle VARCHAR(16);
      CREATE UNIQUE INDEX IF NOT EXISTS users_handle_uq ON users (lower(handle)) WHERE handle IS NOT NULL;

      CREATE TABLE IF NOT EXISTS global_leaderboard (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        username VARCHAR(100) NOT NULL,
        kills INTEGER DEFAULT 0,
        wave_reached INTEGER DEFAULT 1,
        survived_time INTEGER DEFAULT 0,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS global_clans (
        id SERIAL PRIMARY KEY,
        name VARCHAR(100) UNIQUE NOT NULL,
        tag VARCHAR(10) UNIQUE NOT NULL,
        leader_id INTEGER REFERENCES users(id),
        members_count INTEGER DEFAULT 1,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS cloud_saves (
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        save_slot VARCHAR(50) NOT NULL,
        save_data JSONB NOT NULL,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY(user_id, save_slot)
      );
    `);
    console.log('Tablas sincronizadas en Neon PostgreSQL (incluye verificación de cuentas).');
  } catch (err) {
    console.error('Error inicializando tablas en Neon:', err.message);
  }
}
initDB();

// ========================================================
// 2. SERVICIO DE CORREO: GMAIL SMTP (Verificación y alertas)
// ========================================================
const mailer = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: process.env.GMAIL_USER,
    pass: process.env.GMAIL_APP_PASSWORD
  }
});

// Envío de correo: usa Resend por HTTPS (Render bloquea SMTP de Gmail en el plan gratis)
const RESEND_API_KEY = process.env.RESEND_API_KEY || '';
const MAIL_FROM = process.env.MAIL_FROM || 'Dead Horizon <onboarding@resend.dev>';

async function sendMail({ to, subject, html }) {
  if (RESEND_API_KEY) {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: MAIL_FROM, to: [to], subject, html })
    });
    if (!r.ok) {
      const txt = await r.text();
      throw new Error(`Resend ${r.status}: ${txt.slice(0, 200)}`);
    }
    return;
  }
  await mailer.sendMail({ from: `"Dead Horizon" <${process.env.GMAIL_USER}>`, to, subject, html });
}

const MAIL_CONFIGURED = !!(RESEND_API_KEY || (process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD));

if (!MAIL_CONFIGURED) {
  console.warn('AVISO: no hay servicio de correo configurado (RESEND_API_KEY o GMAIL_*).');
} else if (!RESEND_API_KEY) {
  console.warn('AVISO: usando Gmail SMTP, que Render puede bloquear. Recomendado: RESEND_API_KEY.');
} else {
  console.log('Correo configurado con Resend.');
}

// ========================================================
// 3. HELPERS DE VERIFICACIÓN
// ========================================================
function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function requireDB(res) {
  if (!process.env.DATABASE_URL) {
    res.status(503).json({ error: 'El servidor no tiene base de datos configurada. Intenta más tarde.' });
    return false;
  }
  return true;
}

// Genera un token nuevo, guarda solo su hash en Neon y envía el enlace por Gmail
async function sendVerificationEmail(user) {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + VERIFY_TTL_MS);

  await pool.query(
    `UPDATE users SET verification_token_hash = $1, verification_expires_at = $2,
       verification_sent_at = CURRENT_TIMESTAMP WHERE id = $3`,
    [hashToken(token), expires, user.id]
  );

  const link = `${APP_URL}/api/auth/verify?token=${token}`;
  await sendMail({
    to: user.email,
    subject: 'Verifica tu cuenta - Dead Horizon',
    html: `
      <div style="background:#111512; color:#e5ede3; padding:20px; font-family:sans-serif;">
        <h2 style="color:#ffd453;">Verifica tu cuenta, ${escapeHtml(user.username)}</h2>
        <p>Haz clic en el botón para activar tu cuenta de <b>Dead Horizon</b>:</p>
        <p><a href="${link}" style="background:#ffd453; color:#111512; padding:12px 18px; text-decoration:none; font-weight:bold; display:inline-block;">VERIFICAR CUENTA</a></p>
        <p style="font-size:12px; color:#8a9a88;">El enlace caduca en 24 horas. Si no creaste esta cuenta, ignora este correo.</p>
      </div>
    `
  });
}

function verifyPage(res, status, title, message) {
  res.status(status).send(`<!doctype html>
<html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title></head>
<body style="background:#111512;color:#e5ede3;font-family:sans-serif;text-align:center;padding:40px 20px;">
<h2 style="color:#ffd453;">${escapeHtml(title)}</h2>
<p>${escapeHtml(message)}</p>
<p><a href="${escapeHtml(GAME_URL)}" style="color:#ffd453;">Volver a Dead Horizon</a></p>
</body></html>`);
}

// ========================================================
// 4. RUTAS REST: AUTENTICACIÓN, GITHUB, RANKINGS, CLANES
// ========================================================

const PLAYER_ID_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PLAYER_ID_RE = /^CX-[A-Za-z0-9]{4}-[A-Za-z0-9]{4}$/;
function newPlayerId() {
  const b = crypto.randomBytes(8);
  const chars = Array.from(b, (x) => PLAYER_ID_ALPHABET[x % PLAYER_ID_ALPHABET.length]).join('');
  return `CX-${chars.slice(0, 4)}-${chars.slice(4)}`;
}

const WELCOME_BG = 'https://kimkimgod44-cmd.github.io/dead-horizon/assets/bienvenida.jpg';
const WHATSAPP_CANAL = 'https://whatsapp.com/channel/0029VbDDvAt1XquedSsO4w21';

async function sendWelcomeEmail(user) {
  const nick = escapeHtml(user.username);
  const id = escapeHtml(user.player_id);
  const html = `
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#0b0b0d;">
  <tr>
    <td align="center" background="${WELCOME_BG}" style="background-color:#120406;background-image:url('${WELCOME_BG}');background-size:cover;background-position:center top;padding:0;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;">
        <tr>
          <td style="padding:70px 26px 26px 26px;background-color:rgba(0,0,0,0.55);font-family:Arial,Helvetica,sans-serif;color:#f2f2f2;">
            <h1 style="margin:0 0 14px 0;font-size:24px;line-height:30px;color:#ffffff;text-transform:uppercase;letter-spacing:1px;">¡Bienvenido al apocalipsis, ${nick}!</h1>
            <p style="margin:0 0 14px 0;font-size:15px;line-height:22px;color:#e8e8e8;">Tu registro quedó listo. La ciudad cayó en 72 horas y cada superviviente cuenta.</p>
            <p style="margin:0 0 6px 0;font-size:15px;line-height:22px;color:#e8e8e8;">Tu ID de jugador:</p>
            <p style="margin:0 0 14px 0;font-size:22px;line-height:28px;font-family:'Courier New',monospace;color:#ff3b4e;font-weight:bold;letter-spacing:2px;">${id}</p>
            <p style="margin:0 0 14px 0;font-size:15px;line-height:22px;color:#e8e8e8;">Es único y permanente: nadie más lo tendrá y no se puede cambiar. Compártelo con tus amigos para que te agreguen.</p>
            <p style="margin:0 0 18px 0;font-size:15px;line-height:22px;color:#e8e8e8;">Tu nombre y tu apodo también son únicos. Puedes cambiarlos cuando quieras en Perfil.</p>
            <p style="margin:0 0 8px 0;font-size:16px;line-height:22px;color:#ffffff;font-weight:bold;">Primeros pasos:</p>
            <ol style="margin:0 0 20px 0;padding-left:20px;font-size:15px;line-height:23px;color:#e8e8e8;">
              <li>Revisa tu correo y verifica tu cuenta para guardar tu progreso en la nube.</li>
              <li>Elige tu calidad gráfica y tu personaje.</li>
              <li>Reúne suministros, repara un vehículo y llega al punto de extracción antes del anochecer.</li>
              <li>Cada baja, cada día sobrevivido y cada extracción suben tu rango. Empiezas como Novato.</li>
            </ol>
            <p style="margin:0 0 22px 0;font-size:15px;line-height:22px;color:#e8e8e8;">📢 <b>Canal oficial y actualizaciones:</b><br><a href="${WHATSAPP_CANAL}" style="color:#ff3b4e;">${WHATSAPP_CANAL}</a></p>
            <p style="margin:0 0 6px 0;font-size:16px;line-height:22px;color:#ffffff;font-weight:bold;">Buena suerte. La vas a necesitar.</p>
            <p style="margin:0;font-size:12px;line-height:18px;color:#9a9a9a;letter-spacing:1px;">CLONE XIT · APOCALYPSE ZERO</p>
          </td>
        </tr>
      </table>
    </td>
  </tr>
</table>`;
  await sendMail({
    to: user.email,
    subject: '¡Bienvenido al apocalipsis! - Dead Horizon',
    html
  });
}

// Registro con Gmail: crea la cuenta NO verificada y envía el correo
app.post('/api/auth/register', async (req, res) => {
  const { email, password, username } = req.body || {};
  const handle = String((req.body || {}).handle || '').trim();
  if (!email || !password || !username || !handle) {
    return res.status(400).json({ error: 'Faltan campos obligatorios' });
  }
  const NAME_OK = /^[A-Za-z0-9_.-]{3,16}$/;
  if (!NAME_OK.test(handle)) {
    return res.status(400).json({ error: 'El User debe tener de 3 a 16 caracteres (letras, números, _ . -).' });
  }
  if (!NAME_OK.test(String(username).trim())) {
    return res.status(400).json({ error: 'El Apodo debe tener de 3 a 16 caracteres (letras, números, _ . -).' });
  }
  if (password.length < 8) {
    return res.status(400).json({ error: 'La contraseña debe tener al menos 8 caracteres' });
  }
  if (!requireDB(res)) return;
  if (!MAIL_CONFIGURED) {
    return res.status(503).json({ error: 'El servidor no puede enviar correos de verificación todavía.' });
  }
  try {
    const taken = await pool.query(
      'SELECT handle, username FROM users WHERE lower(handle) = lower($1) OR lower(username) = lower($2) LIMIT 1',
      [handle, String(username).trim()]
    );
    if (taken.rows.length) {
      const t = taken.rows[0];
      const what = t.handle && t.handle.toLowerCase() === handle.toLowerCase() ? 'Ese User ya está en uso.' : 'Ese Apodo ya está en uso.';
      return res.status(409).json({ error: what + ' Elige otro.' });
    }
  } catch (err) {
    return res.status(500).json({ error: 'No se pudo validar el registro.' });
  }

  const cleanEmail = String(email).trim().toLowerCase();
  const givenId = typeof req.body.playerId === 'string' && PLAYER_ID_RE.test(req.body.playerId) ? req.body.playerId : null;
  let user;
  try {
    const hash = await bcrypt.hash(password, 10);
    let pid = givenId || newPlayerId();
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const q = await pool.query(
          'INSERT INTO users (email, password_hash, username, verified, player_id, handle) VALUES ($1, $2, $3, false, $4, $5) RETURNING id, email, username, player_id, handle',
          [cleanEmail, hash, String(username).trim(), pid, handle]
        );
        user = q.rows[0];
        break;
      } catch (err) {
        if (err.code === '23505' && String(err.constraint || '').includes('player_id')) {
          pid = newPlayerId(); // el ID ya lo tiene otra cuenta: generamos uno nuevo
          continue;
        }
        throw err;
      }
    }
    if (!user) return res.status(500).json({ error: 'No se pudo asignar un ID de jugador. Intenta de nuevo.' });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'Ese correo ya tiene una cuenta. Inicia sesión.' });
    }
    return res.status(500).json({ error: 'Error al crear la cuenta.' });
  }

  sendWelcomeEmail(user).catch((err) => console.warn('Bienvenida no enviada:', err.message));

  try {
    await sendVerificationEmail(user);
  } catch (err) {
    // Si no se pudo enviar el correo, borramos la cuenta pendiente para que pueda reintentar
    await pool.query('DELETE FROM users WHERE id = $1 AND verified = false', [user.id]).catch(() => {});
    console.warn('No se pudo enviar verificación:', err.message);
    return res.status(502).json({ error: 'No pudimos enviar el correo de verificación. Intenta de nuevo más tarde.' });
  }

  res.status(201).json({
    success: true,
    requiresVerification: true,
    message: 'Te enviamos un correo para verificar tu cuenta. Revisa tu bandeja de entrada y la carpeta de spam.'
  });
});

// Enlace del correo: activa la cuenta
app.get('/api/auth/verify', async (req, res) => {
  const token = String(req.query.token || '');
  if (!/^[a-f0-9]{64}$/.test(token)) {
    return verifyPage(res, 400, 'Enlace no válido', 'El enlace de verificación está incompleto o dañado.');
  }
  if (!process.env.DATABASE_URL) {
    return verifyPage(res, 503, 'Servicio no disponible', 'La base de datos no está configurada.');
  }
  try {
    const r = await pool.query(
      `UPDATE users SET verified = true, verification_token_hash = NULL, verification_expires_at = NULL
       WHERE verification_token_hash = $1 AND verification_expires_at > CURRENT_TIMESTAMP
       RETURNING username`,
      [hashToken(token)]
    );
    if (r.rows.length === 0) {
      return verifyPage(res, 400, 'Enlace caducado o usado', 'Vuelve a iniciar sesión en el juego para recibir un nuevo correo.');
    }
    verifyPage(res, 200, '¡Cuenta verificada!', `Bienvenido, ${r.rows[0].username}. Ya puedes iniciar sesión en el juego.`);
  } catch (err) {
    verifyPage(res, 500, 'Error', 'No se pudo verificar la cuenta. Intenta de nuevo.');
  }
});

// ========================================================
// RECUPERAR CONTRASEÑA
// ========================================================
const RESET_TTL_MS = 60 * 60 * 1000; // el enlace caduca en 1 hora

async function sendResetEmail(user) {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + RESET_TTL_MS);
  await pool.query(
    `UPDATE users SET reset_token_hash = $1, reset_expires_at = $2,
       reset_sent_at = CURRENT_TIMESTAMP WHERE id = $3`,
    [hashToken(token), expires, user.id]
  );
  const link = `${APP_URL}/api/auth/reset-page?token=${token}`;
  await sendMail({
    to: user.email,
    subject: 'Recupera tu contraseña - Dead Horizon',
    html: `
      <div style="background:#111512; color:#e5ede3; padding:20px; font-family:sans-serif;">
        <h2 style="color:#ffd453;">Cambia tu contraseña, ${escapeHtml(user.username)}</h2>
        <p>Recibimos una solicitud para cambiar la contraseña de tu cuenta de <b>Dead Horizon</b>.</p>
        <p><a href="${link}" style="background:#ffd453; color:#111512; padding:12px 18px; text-decoration:none; font-weight:bold; display:inline-block;">CAMBIAR CONTRASEÑA</a></p>
        <p style="font-size:12px; color:#8a9a88;">El enlace caduca en 1 hora y solo se puede usar una vez. Si no pediste este cambio, ignora este correo.</p>
      </div>
    `
  });
}

// Pide el enlace. Siempre responde igual, exista o no la cuenta.
app.post('/api/auth/forgot', async (req, res) => {
  const generic = { success: true, message: 'Si el correo está registrado, te enviamos un enlace para cambiar la contraseña. Revisa también la carpeta de spam.' };
  const email = String((req.body || {}).email || '').trim().toLowerCase();
  if (!email) return res.status(400).json({ error: 'Escribe tu correo.' });
  if (!requireDB(res)) return;
  try {
    const q = await pool.query('SELECT id, email, username, reset_sent_at FROM users WHERE email = $1', [email]);
    const user = q.rows[0];
    if (user && MAIL_CONFIGURED) {
      const sentAt = user.reset_sent_at ? new Date(user.reset_sent_at).getTime() : 0;
      if (Date.now() - sentAt > RESEND_COOLDOWN_MS) {
        try { await sendResetEmail(user); }
        catch (err) { console.warn('Recuperación de contraseña falló:', err.message); }
      }
    }
  } catch (err) {
    console.warn('Error en recuperación:', err.message);
  }
  res.json(generic);
});

// Página donde el usuario escribe la nueva contraseña
app.get('/api/auth/reset-page', (req, res) => {
  const token = String(req.query.token || '');
  if (!/^[a-f0-9]{64}$/.test(token)) {
    return verifyPage(res, 400, 'Enlace no válido', 'El enlace para cambiar la contraseña está incompleto o dañado.');
  }
  res.send(`<!doctype html>
<html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Nueva contraseña - Dead Horizon</title></head>
<body style="background:#111512;color:#e5ede3;font-family:sans-serif;padding:30px 20px;max-width:420px;margin:auto;">
<h2 style="color:#ffd453;">Nueva contraseña</h2>
<form id="f">
<input id="p1" type="password" placeholder="Nueva contraseña (mínimo 8)" required minlength="8" style="width:100%;padding:12px;margin:8px 0;box-sizing:border-box;">
<input id="p2" type="password" placeholder="Repite la contraseña" required minlength="8" style="width:100%;padding:12px;margin:8px 0;box-sizing:border-box;">
<button type="submit" style="width:100%;padding:14px;background:#ffd453;color:#111512;font-weight:bold;border:0;">GUARDAR CONTRASEÑA</button>
</form>
<p id="msg"></p>
<script>
var token = "${token}";
document.getElementById('f').addEventListener('submit', async function (e) {
  e.preventDefault();
  var msg = document.getElementById('msg');
  var p1 = document.getElementById('p1').value;
  var p2 = document.getElementById('p2').value;
  if (p1 !== p2) { msg.textContent = 'Las contraseñas no coinciden.'; return; }
  msg.textContent = 'Guardando...';
  try {
    var r = await fetch('/api/auth/reset', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: token, password: p1 }) });
    var d = await r.json().catch(function () { return {}; });
    msg.textContent = r.ok ? 'Listo. Ya puedes iniciar sesión en el juego con tu nueva contraseña.' : (d.error || 'No se pudo cambiar la contraseña.');
  } catch (err) { msg.textContent = 'Error de conexión. Intenta de nuevo.'; }
});
</script>
</body></html>`);
});

// Guarda la nueva contraseña (un solo uso, caduca en 1 hora)
app.post('/api/auth/reset', async (req, res) => {
  const { token, password } = req.body || {};
  if (!/^[a-f0-9]{64}$/.test(String(token || ''))) return res.status(400).json({ error: 'Enlace no válido.' });
  if (!password || String(password).length < 8) return res.status(400).json({ error: 'La contraseña debe tener al menos 8 caracteres.' });
  if (!requireDB(res)) return;
  try {
    const hash = await bcrypt.hash(String(password), 10);
    const r = await pool.query(
      `UPDATE users SET password_hash = $1, verified = true, reset_token_hash = NULL, reset_expires_at = NULL
       WHERE reset_token_hash = $2 AND reset_expires_at > CURRENT_TIMESTAMP RETURNING id`,
      [hash, hashToken(token)]
    );
    if (r.rows.length === 0) {
      return res.status(400).json({ error: 'El enlace caducó o ya se usó. Pide uno nuevo.' });
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cambiar la contraseña.' });
  }
});

// Login: exige cuenta verificada; si no lo está, reenvía el correo (con cooldown)
app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) return res.status(400).json({ error: 'Credenciales incompletas' });
  if (!requireDB(res)) return;

  try {
    const q = await pool.query('SELECT * FROM users WHERE email = $1', [String(email).trim().toLowerCase()]);
    const user = q.rows[0];
    if (!user || !user.password_hash) {
      return res.status(401).json({ error: 'Correo o contraseña incorrectos' });
    }

    const match = await bcrypt.compare(password, user.password_hash);
    if (!match) return res.status(401).json({ error: 'Correo o contraseña incorrectos' });

    if (!user.verified) {
      const sentAt = user.verification_sent_at ? new Date(user.verification_sent_at).getTime() : 0;
      let resent = false;
      if (Date.now() - sentAt > RESEND_COOLDOWN_MS && MAIL_CONFIGURED) {
        try {
          await sendVerificationEmail(user);
          resent = true;
        } catch (err) {
          console.warn('Reenvío de verificación falló:', err.message);
        }
      }
      return res.status(403).json({
        code: 'EMAIL_NOT_VERIFIED',
        error: resent
          ? 'Tu cuenta aún no está verificada. Te reenviamos el correo de verificación.'
          : 'Tu cuenta aún no está verificada. Revisa tu correo y usa el enlace de verificación.'
      });
    }

    const token = jwt.sign({ id: user.id, email: user.email, username: user.username }, JWT_SECRET, { expiresIn: '30d' });
    res.json({ success: true, token, user: { id: user.id, email: user.email, username: user.username } });
  } catch (err) {
    res.status(500).json({ error: 'Error en el servidor al iniciar sesión.' });
  }
});

// Configuración pública de GitHub para que el cliente inicie el flujo OAuth
app.get('/api/auth/github/config', (req, res) => {
  res.json({ clientId: process.env.GITHUB_CLIENT_ID || null });
});

// Autenticación con GitHub OAuth: solo acepta correos verificados en GitHub
app.post('/api/auth/github', async (req, res) => {
  const { code } = req.body || {};
  if (!code) return res.status(400).json({ error: 'Código OAuth requerido' });
  if (!requireDB(res)) return;

  try {
    const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        client_id: process.env.GITHUB_CLIENT_ID,
        client_secret: process.env.GITHUB_CLIENT_SECRET,
        code
      })
    });
    const tokenData = await tokenRes.json();
    if (tokenData.error || !tokenData.access_token) {
      throw new Error(tokenData.error_description || 'no se obtuvo token de GitHub');
    }

    const gh = { Authorization: `Bearer ${tokenData.access_token}`, 'User-Agent': 'dead-horizon-server', Accept: 'application/vnd.github+json' };

    const userRes = await fetch('https://api.github.com/user', { headers: gh });
    const ghUser = await userRes.json();

    // Pedimos los correos de la cuenta y tomamos solo uno verificado por GitHub
    const emailsRes = await fetch('https://api.github.com/user/emails', { headers: gh });
    const emails = await emailsRes.json();
    const verifiedEmail = Array.isArray(emails)
      ? (emails.find(e => e.primary && e.verified) || emails.find(e => e.verified))
      : null;
    if (!verifiedEmail) {
      throw new Error('tu cuenta de GitHub no tiene un correo verificado. Verifícalo en github.com/settings/emails.');
    }

    const email = verifiedEmail.email.toLowerCase();
    const username = ghUser.name || ghUser.login;
    const githubId = String(ghUser.id);

    const q = await pool.query(
      `INSERT INTO users (email, username, github_id, verified)
       VALUES ($1, $2, $3, true)
       ON CONFLICT (email) DO UPDATE SET github_id = $3, verified = true
       RETURNING id`,
      [email, username, githubId]
    );
    const userId = q.rows[0].id;

    const token = jwt.sign({ id: userId, email, username }, JWT_SECRET, { expiresIn: '30d' });
    res.json({ success: true, token, user: { id: userId, email, username } });
  } catch (err) {
    res.status(500).json({ error: 'Error autenticando con GitHub: ' + err.message });
  }
});

// Exige sesión válida (token JWT) y devuelve los datos del usuario
function requireAuth(req, res) {
  const m = (req.headers.authorization || '').match(/^Bearer (.+)$/);
  if (!m) { res.status(401).json({ error: 'Inicia sesión para continuar.' }); return null; }
  try { return jwt.verify(m[1], JWT_SECRET); }
  catch (e) { res.status(401).json({ error: 'Tu sesión caducó. Vuelve a iniciar sesión.' }); return null; }
}

// Ranking global (Leaderboard)
app.get('/api/leaderboard', async (req, res) => {
  try {
    if (process.env.DATABASE_URL) {
      const q = await pool.query('SELECT username, kills, wave_reached, survived_time FROM global_leaderboard ORDER BY kills DESC LIMIT 25');
      return res.json({ leaderboard: q.rows });
    }
    res.json({ leaderboard: [] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Guardar puntaje en el ranking
app.post('/api/leaderboard/submit', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  const { kills, wave_reached, survived_time } = req.body || {};

  try {
    if (process.env.DATABASE_URL) {
      await pool.query(`
        INSERT INTO global_leaderboard (user_id, username, kills, wave_reached, survived_time)
        VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (user_id) DO UPDATE SET
          kills = GREATEST(global_leaderboard.kills, EXCLUDED.kills),
          wave_reached = GREATEST(global_leaderboard.wave_reached, EXCLUDED.wave_reached),
          survived_time = GREATEST(global_leaderboard.survived_time, EXCLUDED.survived_time),
          updated_at = CURRENT_TIMESTAMP
      `, [auth.id, auth.username, kills || 0, wave_reached || 1, survived_time || 0]);
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Guardado y carga en la nube (solo cuentas verificadas)
app.post('/api/saves/cloud-save', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  const { slot, saveData } = req.body || {};
  if (!saveData) return res.status(400).json({ error: 'Faltan datos de guardado' });
  const email = auth.email;

  try {
    if (process.env.DATABASE_URL) {
      const r = await pool.query(`
        INSERT INTO cloud_saves (user_id, save_slot, save_data)
        SELECT id, $2, $3 FROM users WHERE email = $1 AND verified = true
        ON CONFLICT (user_id, save_slot) DO UPDATE SET
          save_data = EXCLUDED.save_data,
          updated_at = CURRENT_TIMESTAMP
        RETURNING user_id
      `, [String(email).trim().toLowerCase(), slot || 'slot_1', JSON.stringify(saveData)]);
      if (r.rowCount === 0) {
        return res.status(403).json({ error: 'La cuenta no existe o no está verificada.' });
      }
    }
    res.json({ success: true, message: 'Partida sincronizada en Neon Cloud.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Cuentas recientes (solo nombres y fecha; nunca correos). Requiere sesión.
app.get('/api/users/recent', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const r = await pool.query(
      'SELECT username, created_at FROM users WHERE verified = true ORDER BY created_at DESC LIMIT 30'
    );
    res.json({ users: r.rows.map((u) => ({ nick: u.username, createdAt: u.created_at })) });
  } catch (err) {
    res.status(500).json({ error: 'No se pudieron cargar las cuentas.' });
  }
});

// Descarga todas las partidas en la nube de la cuenta (requiere sesión)
app.get('/api/saves/cloud-all', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const r = await pool.query('SELECT save_slot, save_data, updated_at FROM cloud_saves WHERE user_id = $1', [auth.id]);
    res.json({ saves: r.rows.map((x) => ({ slot: x.save_slot, save_data: x.save_data, updated_at: x.updated_at })) });
  } catch (err) {
    res.status(500).json({ error: 'No se pudieron cargar las partidas.' });
  }
});

app.get('/api/health', (req, res) => {
  res.json({ status: 'online', game: 'Dead Horizon Multiplayer Server', time: new Date() });
});

// ========================================================
// 5. MULTIJUGADOR COOPERATIVO EN TIEMPO REAL (WEBSOCKETS)
// ========================================================
const wss = new WebSocketServer({ server });
const players = new Map(); // socket -> playerData

wss.on('connection', (ws) => {
  const playerId = 'p_' + Math.random().toString(36).substring(2, 9);

  ws.on('message', (message) => {
    try {
      const msg = JSON.parse(message);

      if (msg.type === 'join') {
        players.set(ws, {
          id: playerId,
          username: msg.username || 'Superviviente',
          character: msg.character || 'fighter_male',
          x: msg.x || 0,
          y: msg.y || 0,
          z: msg.z || 16,
          yaw: msg.yaw || 0,
          action: 'idle',
          health: 100
        });

        const playerList = Array.from(players.values());
        ws.send(JSON.stringify({ type: 'init', selfId: playerId, players: playerList }));
        broadcast({ type: 'player_joined', player: players.get(ws) }, ws);
        return;
      }

      if (msg.type === 'move') {
        const p = players.get(ws);
        if (!p) return;
        p.x = msg.x;
        p.y = msg.y;
        p.z = msg.z;
        p.yaw = msg.yaw;
        p.action = msg.action;
        p.health = msg.health;
        broadcast({ type: 'player_moved', id: playerId, x: p.x, y: p.y, z: p.z, yaw: p.yaw, action: p.action, health: p.health }, ws);
        return;
      }

      if (msg.type === 'shoot') {
        broadcast({ type: 'player_shoot', id: playerId, origin: msg.origin, direction: msg.direction, weapon: msg.weapon }, ws);
        return;
      }

      if (msg.type === 'chat') {
        broadcast({ type: 'chat_msg', id: playerId, username: msg.username, text: msg.text });
        return;
      }
    } catch (e) {
      console.warn('Mensaje WebSocket inválido:', e.message);
    }
  });

  ws.on('close', () => {
    players.delete(ws);
    broadcast({ type: 'player_left', id: playerId });
  });
});

function broadcast(data, excludeWs = null) {
  const payload = JSON.stringify(data);
  for (const client of wss.clients) {
    if (client !== excludeWs && client.readyState === WebSocket.OPEN) {
      client.send(payload);
    }
  }
}

server.listen(port, () => {
  console.log(`Servidor Multijugador y API Dead Horizon activo en puerto ${port}`);
});
