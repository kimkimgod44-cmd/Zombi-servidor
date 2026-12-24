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
      ALTER TABLE users ALTER COLUMN email DROP NOT NULL;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS handle VARCHAR(16);
      CREATE UNIQUE INDEX IF NOT EXISTS users_handle_uq ON users (lower(handle)) WHERE handle IS NOT NULL;
      CREATE INDEX IF NOT EXISTS users_lower_username_idx ON users (lower(username));
      CREATE INDEX IF NOT EXISTS users_lower_player_id_idx ON users (lower(player_id));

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

      CREATE TABLE IF NOT EXISTS direct_messages (
        id SERIAL PRIMARY KEY,
        from_name VARCHAR(40) NOT NULL,
        to_name VARCHAR(40) NOT NULL,
        text VARCHAR(300) NOT NULL,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS dm_from_to_idx ON direct_messages (lower(from_name), lower(to_name));
      CREATE TABLE IF NOT EXISTS identity_claims (
        player_id VARCHAR(20) NOT NULL,
        field VARCHAR(10) NOT NULL,
        value VARCHAR(40) NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS identity_claims_uq ON identity_claims (field, lower(value));
      CREATE INDEX IF NOT EXISTS identity_claims_player ON identity_claims (player_id);
      CREATE TABLE IF NOT EXISTS clans (
        id SERIAL PRIMARY KEY,
        name VARCHAR(40) UNIQUE NOT NULL,
        tag VARCHAR(6) UNIQUE NOT NULL,
        leader_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        level INTEGER DEFAULT 1,
        max_members INTEGER DEFAULT 10,
        buff VARCHAR(80) DEFAULT '+5% XP en equipo',
        description VARCHAR(160) DEFAULT '',
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS clan_members (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        clan_id INTEGER REFERENCES clans(id) ON DELETE CASCADE,
        joined_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS user_data (
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        data_key VARCHAR(80) NOT NULL,
        value JSONB NOT NULL,
        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, data_key)
      );
      CREATE TABLE IF NOT EXISTS friend_requests (
        id SERIAL PRIMARY KEY,
        from_name VARCHAR(40) NOT NULL,
        to_name VARCHAR(40) NOT NULL,
        status VARCHAR(12) DEFAULT 'enviada',
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      );
      ALTER TABLE users ADD COLUMN IF NOT EXISTS coins INTEGER DEFAULT 350;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS gold INTEGER DEFAULT 0;
      CREATE TABLE IF NOT EXISTS mail (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        subject VARCHAR(80) NOT NULL,
        gold INTEGER NOT NULL DEFAULT 0,
        claimed BOOLEAN DEFAULT false,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (user_id, subject)
      );
      ALTER TABLE users ADD COLUMN IF NOT EXISTS banner_id VARCHAR(20) DEFAULT 'default';
      ALTER TABLE users ADD COLUMN IF NOT EXISTS daily_claim DATE;
      CREATE TABLE IF NOT EXISTS shop_owned (
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        item_id VARCHAR(40) NOT NULL,
        bought_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, item_id)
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
  const body = req.body || {};
  const handle = String(body.handle || '').trim();
  const nick = String(body.username || '').trim();
  const password = String(body.password || '');
  const NAME_OK = /^[A-Za-z0-9_.-]{3,16}$/;
  if (!handle || !nick || !password) {
    return res.status(400).json({ error: 'Faltan campos: User, Apodo y contraseña.' });
  }
  if (!NAME_OK.test(handle)) {
    return res.status(400).json({ error: 'El User debe tener de 3 a 16 caracteres (letras, números, _ . -).' });
  }
  if (!NAME_OK.test(nick)) {
    return res.status(400).json({ error: 'El Apodo debe tener de 3 a 16 caracteres (letras, números, _ . -).' });
  }
  if (password.length < 8) {
    return res.status(400).json({ error: 'La contraseña debe tener al menos 8 caracteres.' });
  }
  if (!requireDB(res)) return;

  try {
    const taken = await pool.query(
      'SELECT handle, username FROM users WHERE lower(handle) = lower($1) OR lower(username) = lower($2) LIMIT 1',
      [handle, nick]
    );
    if (taken.rows.length) {
      const t = taken.rows[0];
      const what = t.handle && t.handle.toLowerCase() === handle.toLowerCase() ? 'Ese User ya está en uso.' : 'Ese Apodo ya está en uso.';
      return res.status(409).json({ error: what + ' Elige otro.' });
    }

    const givenId = typeof body.playerId === 'string' && PLAYER_ID_RE.test(body.playerId) ? body.playerId : null;
    const hash = await bcrypt.hash(password, 10);
    let pid = givenId || newPlayerId();
    let user = null;
    for (let attempt = 0; attempt < 5 && !user; attempt++) {
      try {
        const q = await pool.query(
          `INSERT INTO users (email, password_hash, username, verified, player_id, handle)
           VALUES (NULL, $1, $2, true, $3, $4) RETURNING id, username, player_id, handle`,
          [hash, nick, pid, handle]
        );
        user = q.rows[0];
      } catch (err) {
        if (err.code === '23505' && String(err.constraint || '').includes('player_id')) {
          pid = newPlayerId();
          continue;
        }
        throw err;
      }
    }
    if (!user) return res.status(500).json({ error: 'No se pudo asignar un ID de jugador. Intenta de nuevo.' });

    const token = jwt.sign({ id: user.id, username: user.username, handle: user.handle }, JWT_SECRET, { expiresIn: '30d' });
    res.status(201).json({
      success: true,
      token,
      user: { id: user.id, username: user.username, handle: user.handle, playerId: user.player_id }
    });
  } catch (err) {
    res.status(500).json({ error: 'Error al crear la cuenta.' });
  }
});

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

// Login: exige cuenta verificada; si no lo está, reenvía el correo (con cooldown)
app.post('/api/auth/login', async (req, res) => {
  const body = req.body || {};
  const ident = String(body.identifier || body.email || body.handle || '').trim();
  const password = String(body.password || '');
  if (!ident || !password) return res.status(400).json({ error: 'Escribe tu User o correo y tu contraseña.' });
  if (!requireDB(res)) return;

  try {
    const q = await pool.query(
      'SELECT * FROM users WHERE lower(handle) = lower($1) OR lower(email) = lower($1) LIMIT 1',
      [ident]
    );
    const user = q.rows[0];
    if (!user || !user.password_hash) {
      return res.status(401).json({ error: 'User o contraseña incorrectos.' });
    }
    const match = await bcrypt.compare(password, user.password_hash);
    if (!match) return res.status(401).json({ error: 'User o contraseña incorrectos.' });

    const token = jwt.sign({ id: user.id, email: user.email, username: user.username, handle: user.handle }, JWT_SECRET, { expiresIn: '30d' });
    res.json({ success: true, token, user: { id: user.id, email: user.email, username: user.username, handle: user.handle, playerId: user.player_id || null } });
  } catch (err) {
    res.status(500).json({ error: 'Error en el servidor al iniciar sesión.' });
  }
});

// Configuración pública de Gi
