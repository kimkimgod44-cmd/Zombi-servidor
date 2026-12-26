const express = require('express');
const { createRateLimiter } = require('./server-rate-limit.cjs');
const { validateLeaderboardSubmission, validateCloudSave } = require('./server-input-guards.cjs');
const cors = require('cors');
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const nodemailer = require('nodemailer');
const { validateUsersSchema } = require('./db-schema-guard.cjs');
const { createDatabaseConfig } = require('./server-db-config.cjs');
const { resolveSocketIdentity } = require('./server-ws-auth.cjs');
const { findUniqueSocketRecipient } = require('./server-ws-routing.cjs');
const { checkRoomAdmission } = require('./server-ws-room.cjs');
const { rebindDisconnectedSession, electRoomHost, buildRoomSnapshot } = require('./server-ws-session.cjs');
const { acceptHostZombieSnapshot } = require('./server-ws-zombies.cjs');
const { removeFriendRelation } = require('./server-friend-relations.cjs');
const { normalizeMatchLedger, mergeMatchLedgers } = require('./server-match-ledger.cjs');
const { findAuthUser } = require('./server-auth-lookup.cjs');
require('dotenv').config();

const app = express();
app.set('trust proxy', 1); // Render está detrás de un proxy HTTPS.
const apiRateLimit = createRateLimiter({ windowMs: 60_000, max: 300 });
const authRateLimit = createRateLimiter({ windowMs: 15 * 60_000, max: 12 });
const friendRateLimit = createRateLimiter({ windowMs: 60_000, max: 30 });
const saveRateLimit = createRateLimiter({ windowMs: 60_000, max: 90 });
const economyRateLimit = createRateLimiter({ windowMs: 60_000, max: 30 });
const server = http.createServer(app);
const port = process.env.PORT || 10000;

const { requireJwtSecret } = require('./jwt-secret-guard.cjs');
// Fallar al arrancar si falta la clave: nunca firmar sesiones con un secreto público.
const JWT_SECRET = requireJwtSecret(process.env.JWT_SECRET);

// URL pública de este servidor (Render) y URL del juego (para volver tras verificar)
const APP_URL = (process.env.APP_URL || `http://localhost:${port}`).replace(/\/$/, '');
const GAME_URL = (process.env.GAME_URL || APP_URL).replace(/\/$/, '');
const VERIFY_TTL_MS = 24 * 60 * 60 * 1000;   // el enlace caduca en 24 h
const RESEND_COOLDOWN_MS = 60 * 1000;        // no reenviar más de 1 vez por minuto

app.use(cors());
app.use(express.json({ limit: '5mb' }));
app.use('/api/', apiRateLimit); // las partidas guardadas pueden pesar más de 100 KB

// ========================================================
// 1. BASE DE DATOS GLOBAL: NEON POSTGRESQL (Tablas y Rankings)
// ========================================================
// Las cuentas existentes del proyecto viven en public. Otro esquema solo si se configura explícitamente.
const APP_DB_SCHEMA = process.env.DB_SCHEMA || 'public';
const pool = new Pool(createDatabaseConfig(process.env.DATABASE_URL, APP_DB_SCHEMA, false));

// La API no debe escribir en una tabla users de otro formato.
let dbReady = false;
let dbInitError = 'not_initialized';

async function initDB() {
  if (!process.env.DATABASE_URL) {
    console.warn('AVISO: DATABASE_URL no configurado. Las cuentas no se pueden crear ni verificar.');
    return;
  }
  try {
    // Crear un esquema propio es aditivo: nunca renombra ni altera public.users.
    await pool.query(`CREATE SCHEMA IF NOT EXISTS ${APP_DB_SCHEMA}`);
    const existingUsers = await pool.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'users'"
    );
    if (existingUsers.rows.length) {
      const compatibility = validateUsersSchema(existingUsers.rows);
      if (!compatibility.compatible) {
        const error = new Error('La tabla users existente no es compatible con el esquema de cuentas de Dead Horizon.');
        error.code = 'INCOMPATIBLE_USERS_SCHEMA';
        error.missingColumns = compatibility.missing;
        throw error;
      }
    }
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
      CREATE SEQUENCE IF NOT EXISTS player_id_seq START WITH 4 INCREMENT BY 1;
      SELECT setval('player_id_seq', GREATEST((SELECT last_value FROM player_id_seq), 3), (SELECT is_called FROM player_id_seq));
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
        from_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        to_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        from_name VARCHAR(40) NOT NULL,
        to_name VARCHAR(40) NOT NULL,
        text VARCHAR(300) NOT NULL,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      );
      ALTER TABLE direct_messages ADD COLUMN IF NOT EXISTS from_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE;
      ALTER TABLE direct_messages ADD COLUMN IF NOT EXISTS to_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE;
      CREATE INDEX IF NOT EXISTS dm_users_created_idx ON direct_messages (from_user_id, to_user_id, created_at DESC);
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
      ALTER TABLE friend_requests ADD COLUMN IF NOT EXISTS from_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE;
      ALTER TABLE friend_requests ADD COLUMN IF NOT EXISTS to_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE;
      CREATE INDEX IF NOT EXISTS friend_requests_from_user_idx ON friend_requests (from_user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS friend_requests_to_user_idx ON friend_requests (to_user_id, created_at DESC);
      ALTER TABLE users ADD COLUMN IF NOT EXISTS coins INTEGER DEFAULT 350;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS banner_id VARCHAR(20) DEFAULT 'default';
      ALTER TABLE users ADD COLUMN IF NOT EXISTS daily_claim DATE;
      CREATE TABLE IF NOT EXISTS shop_owned (
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        item_id VARCHAR(40) NOT NULL,
        bought_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, item_id)
      );
      ALTER TABLE users ADD COLUMN IF NOT EXISTS gold INTEGER DEFAULT 0;
      CREATE TABLE IF NOT EXISTS mails (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        subject VARCHAR(120) NOT NULL,
        gold INTEGER DEFAULT 0,
        claimed BOOLEAN DEFAULT false,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS mails_user_idx ON mails (user_id);
    `);
    dbReady = true;
    dbInitError = null;
    console.log('Tablas sincronizadas en Neon PostgreSQL (incluye verificación de cuentas).');
  } catch (err) {
    dbReady = false;
    dbInitError = err.code === 'INCOMPATIBLE_USERS_SCHEMA' ? 'schema_incompatible' : 'initialization_failed';
    console.error('Error inicializando tablas en Neon:', err.message, err.missingColumns || '');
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
  if (!dbReady) {
    res.status(503).json({ error: 'La base de datos aún no está lista o requiere una migración compatible.' });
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
const PLAYER_ID_RE = /^CX-[A-Za-z0-9]{4}-[A-Za-z0-9]{4}(?:--\d{2,})?$/;
async function newPlayerId() {
  const result = await pool.query("SELECT nextval('player_id_seq') AS n");
  const n = Number(result.rows[0].n);
  if (!Number.isSafeInteger(n) || n < 4 || n > 9999) {
    throw new Error('Se agotó el rango de ID públicos.');
  }
  return `CX-0000-${String(n).padStart(4, '0')}`;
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
app.post('/api/auth/register', authRateLimit, async (req, res) => {
  const body = req.body || {};
  const email = String(body.email || '').trim().toLowerCase();
  const handle = String(body.handle || '').trim();
  const nick = String(body.username || '').trim();
  const password = String(body.password || '');
  const NAME_OK = /^[A-Za-z0-9_.-]{3,16}$/;
  const EMAIL_OK = /^[a-z0-9._%+-]{6,64}@(gmail|googlemail)\.com$/;
  if (!email || !handle || !nick || !password) {
    return res.status(400).json({ error: 'Faltan campos: Gmail, User, Apodo y contraseña.' });
  }
  if (!EMAIL_OK.test(email)) return res.status(400).json({ error: 'Escribe un Gmail válido.' });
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
  if (!MAIL_CONFIGURED) return res.status(503).json({ error: 'El servicio de correo no está configurado. No se puede verificar la cuenta ahora.' });

  try {
    const taken = await pool.query(
      'SELECT email, handle, username FROM users WHERE lower(email) = $1 OR lower(handle) IN ($2, $3) OR lower(username) IN ($2, $3) LIMIT 1',
      [email, handle.toLowerCase(), nick.toLowerCase()]
    );
    if (taken.rows.length) {
      const t = taken.rows[0];
      const what = t.email && t.email.toLowerCase() === email ? 'Ese Gmail ya está registrado.' :
        [t.handle, t.username].some((v) => v && v.toLowerCase() === handle.toLowerCase()) ? 'Ese User ya está en uso.' : 'Ese Apodo ya está en uso.';
      return res.status(409).json({ error: what + ' Elige otro.' });
    }

    const hash = await bcrypt.hash(password, 10);
    let pid = await newPlayerId();
    let user = null;
    for (let attempt = 0; attempt < 5 && !user; attempt++) {
      try {
        const q = await pool.query(
          `INSERT INTO users (email, password_hash, username, verified, player_id, handle)
           VALUES ($1, $2, $3, false, $4, $5) RETURNING id, email, username, player_id, handle`,
          [email, hash, nick, pid, handle]
        );
        user = q.rows[0];
      } catch (err) {
        if (err.code === '23505' && String(err.constraint || '').includes('player_id')) {
          pid = await newPlayerId();
          continue;
        }
        throw err;
      }
    }
    if (!user) return res.status(500).json({ error: 'No se pudo asignar un ID de jugador. Intenta de nuevo.' });

    try {
      await sendVerificationEmail(user);
    } catch (mailError) {
      console.error('No se pudo enviar la verificación:', mailError.message);
      return res.status(503).json({ error: 'La cuenta se creó, pero no se pudo enviar el correo. Intenta iniciar sesión más tarde para reenviar la verificación.' });
    }

    res.status(201).json({
      success: true,
      requiresVerification: true,
      message: 'Cuenta creada. Revisa tu Gmail y verifica tu cuenta antes de iniciar sesión.'
    });
  } catch (err) {
    console.error('Error registrando cuenta:', err.message);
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
app.post('/api/auth/login', authRateLimit, async (req, res) => {
  const body = req.body || {};
  const ident = String(body.identifier || body.email || body.handle || '').trim();
  const password = String(body.password || '');
  if (!ident || !password) return res.status(400).json({ error: 'Escribe tu User o correo y tu contraseña.' });
  if (!requireDB(res)) return;

  try {
    const user = await findAuthUser(pool, ident);
    if (!user || !user.password_hash) {
      return res.status(401).json({ error: 'User o contraseña incorrectos.' });
    }
    const match = await bcrypt.compare(password, user.password_hash);
    if (!match) return res.status(401).json({ error: 'User o contraseña incorrectos.' });

    if (!user.verified) {
      if (!user.email) return res.status(403).json({ error: 'La cuenta no tiene un correo de verificación asociado. Contacta con soporte.' });
      const sentAt = user.verification_sent_at ? new Date(user.verification_sent_at).getTime() : 0;
      if (Date.now() - sentAt >= RESEND_COOLDOWN_MS) {
        try { await sendVerificationEmail(user); }
        catch (mailError) {
          console.error('No se pudo reenviar la verificación:', mailError.message);
          return res.status(503).json({ error: 'No se pudo enviar el correo de verificación. Intenta más tarde.' });
        }
      }
      return res.status(403).json({ error: 'Tu cuenta aún no está verificada. Revisa tu Gmail; si el correo no llega, intenta iniciar sesión de nuevo en un minuto.' });
    }

    const token = jwt.sign({ id: user.id, email: user.email, username: user.username, handle: user.handle }, JWT_SECRET, { expiresIn: '30d' });
    res.json({ success: true, token, user: { id: user.id, email: user.email, username: user.username, handle: user.handle, playerId: user.player_id || null } });
  } catch (err) {
    res.status(500).json({ error: 'Error en el servidor al iniciar sesión.' });
  }
});

// Configuración pública de GitHub para que el cliente inicie el flujo OAuth
app.get('/api/auth/github/config', (req, res) => {
  res.json({ clientId: process.env.GITHUB_CLIENT_ID || null });
});

// Autenticación con GitHub OAuth: solo acepta correos verificados en GitHub
app.post('/api/auth/github', authRateLimit, async (req, res) => {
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

// Comprueba que el JWT siga vigente y que la cuenta exista y continúe verificada.
// Devuelve la identidad canónica para evitar confiar en datos antiguos del navegador.
app.get('/api/auth/me', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const userId = Number(auth.id);
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    return res.status(401).json({ success: false, error: 'Sesión no válida. Inicia sesión de nuevo.' });
  }
  try {
    const result = await pool.query(
      'SELECT id, email, username, handle, player_id, verified FROM users WHERE id = $1 LIMIT 1',
      [userId]
    );
    const user = result.rows[0];
    if (!user || !user.verified) {
      return res.status(401).json({ success: false, error: 'La cuenta ya no está disponible o no está verificada.' });
    }
    return res.json({
      success: true,
      user: {
        id: user.id,
        email: user.email,
        username: user.username,
        handle: user.handle || auth.handle || null,
        playerId: user.player_id || null
      }
    });
  } catch (err) {
    console.error('Error comprobando sesión:', err.message);
    return res.status(500).json({ success: false, error: 'No se pudo comprobar la sesión.' });
  }
});

// Ranking global (Leaderboard)
app.get('/api/leaderboard', async (req, res) => {
  if (!requireDB(res)) return;
  try {
    const q = await pool.query('SELECT username, kills, wave_reached, survived_time FROM global_leaderboard ORDER BY kills DESC, wave_reached DESC, survived_time DESC LIMIT 25');
    return res.json({ leaderboard: q.rows });
  } catch (err) {
    console.error('Error en /api/leaderboard:', err.message);
    res.status(500).json({ error: 'No se pudo cargar el ranking.' });
  }
});

// Guardar puntaje en el ranking
app.post('/api/leaderboard/submit', saveRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const validation = validateLeaderboardSubmission(req.body);
  if (!validation.ok) return res.status(400).json({ error: validation.error });
  const { kills, wave_reached, survived_time } = validation.values;

  try {
    await pool.query(`
      INSERT INTO global_leaderboard (user_id, username, kills, wave_reached, survived_time)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (user_id) DO UPDATE SET
        username = EXCLUDED.username,
        kills = EXCLUDED.kills,
        wave_reached = EXCLUDED.wave_reached,
        survived_time = EXCLUDED.survived_time,
        updated_at = CURRENT_TIMESTAMP
      WHERE
        (EXCLUDED.kills, EXCLUDED.wave_reached, EXCLUDED.survived_time)
        >
        (global_leaderboard.kills, global_leaderboard.wave_reached, global_leaderboard.survived_time)
    `, [auth.id, auth.username, kills, wave_reached, survived_time]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Guardado y carga en la nube (cualquier cuenta con sesión válida)
app.post('/api/saves/cloud-save', saveRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const validation = validateCloudSave(req.body || {});
  if (!validation.ok) return res.status(400).json({ error: validation.error });
  const { slot, serialized } = validation;
  let incomingUpdatedAt;
  try {
    const parsedSave = JSON.parse(serialized);
    const parsedTime = Date.parse(parsedSave.updatedAt);
    if (!Number.isFinite(parsedTime)) {
      return res.status(400).json({ error: 'La partida no contiene una fecha de actualización válida.' });
    }
    incomingUpdatedAt = new Date(parsedTime).toISOString();
  } catch (_) {
    return res.status(400).json({ error: 'Los datos de la partida no son válidos.' });
  }

  try {
    const r = await pool.query(`
      INSERT INTO cloud_saves (user_id, save_slot, save_data)
      VALUES ($1, $2, $3)
      ON CONFLICT (user_id, save_slot) DO UPDATE SET
        save_data = EXCLUDED.save_data,
        updated_at = CURRENT_TIMESTAMP
      WHERE (
        CASE WHEN COALESCE(EXCLUDED.save_data #>> '{horde,wave}', '') ~ '^[0-9]+$'
          THEN (EXCLUDED.save_data #>> '{horde,wave}')::numeric ELSE 0 END,
        CASE WHEN COALESCE(EXCLUDED.save_data #>> '{stats,kills}', '') ~ '^[0-9]+$'
          THEN (EXCLUDED.save_data #>> '{stats,kills}')::numeric ELSE 0 END,
        CASE WHEN COALESCE(EXCLUDED.save_data->>'playTime', '') ~ '^[0-9]+$'
          THEN (EXCLUDED.save_data->>'playTime')::numeric ELSE 0 END,
        CASE WHEN COALESCE(EXCLUDED.save_data #>> '{stats,distance}', '') ~ '^[0-9]+([.][0-9]+)?$'
          THEN (EXCLUDED.save_data #>> '{stats,distance}')::numeric ELSE 0 END,
        $4::timestamptz
      ) >= (
        CASE WHEN COALESCE(cloud_saves.save_data #>> '{horde,wave}', '') ~ '^[0-9]+$'
          THEN (cloud_saves.save_data #>> '{horde,wave}')::numeric ELSE 0 END,
        CASE WHEN COALESCE(cloud_saves.save_data #>> '{stats,kills}', '') ~ '^[0-9]+$'
          THEN (cloud_saves.save_data #>> '{stats,kills}')::numeric ELSE 0 END,
        CASE WHEN COALESCE(cloud_saves.save_data->>'playTime', '') ~ '^[0-9]+$'
          THEN (cloud_saves.save_data->>'playTime')::numeric ELSE 0 END,
        CASE WHEN COALESCE(cloud_saves.save_data #>> '{stats,distance}', '') ~ '^[0-9]+([.][0-9]+)?$'
          THEN (cloud_saves.save_data #>> '{stats,distance}')::numeric ELSE 0 END,
        COALESCE(NULLIF(cloud_saves.save_data->>'updatedAt', '')::timestamptz, cloud_saves.updated_at)
      )
      RETURNING user_id
    `, [auth.id, slot, serialized, incomingUpdatedAt]);
    if (r.rowCount === 0) {
      const exists = await pool.query('SELECT 1 FROM users WHERE id = $1', [auth.id]);
      if (!exists.rows.length) return res.status(404).json({ error: 'La cuenta ya no existe.' });
      return res.status(409).json({ error: 'Existe una partida más reciente en la nube. Se conservaron esos datos.' });
    }
    res.json({ success: true, message: 'Partida sincronizada en Neon Cloud.' });
  } catch (err) {
    console.error('Error en /api/saves/cloud-save:', err.message);
    res.status(500).json({ error: 'No se pudo guardar en la nube. Intenta de nuevo.' });
  }
});

// Caché en memoria para búsquedas instantáneas (TTL: 45 segundos)
const userSearchCache = new Map();

// Buscar si una cuenta existe por nombre o ID antes de agregarla (optimizado e indexado)
app.get('/api/users/search', async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.json({ found: false });
  const key = q.toLowerCase();
  const cached = userSearchCache.get(key);
  if (cached && Date.now() < cached.exp) {
    res.setHeader('X-Cache', 'HIT');
    return res.json(cached.data);
  }
  if (!process.env.DATABASE_URL) return res.json({ found: true, user: { nick: q, id: null } });
  try {
    const r = await pool.query(
      'SELECT id, username, player_id, created_at FROM users WHERE lower(username) = $1 OR lower(player_id) = $1 LIMIT 1',
      [key]
    );
    let data;
    if (!r.rows.length) {
      data = { found: false };
    } else {
      const u = r.rows[0];
      data = { found: true, user: { nick: u.username, id: u.player_id || ('CX-' + u.id), createdAt: u.created_at } };
    }
    userSearchCache.set(key, { data, exp: Date.now() + 45000 });
    if (userSearchCache.size > 200) {
      const oldest = userSearchCache.keys().next().value;
      userSearchCache.delete(oldest);
    }
    res.setHeader('X-Cache', 'MISS');
    return res.json(data);
  } catch (err) {
    return res.status(500).json({ error: 'Error al buscar usuario.' });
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
// Sincronización acumulativa de estadísticas por partida.
// El bloqueo de fila hace que dos dispositivos puedan fusionar en paralelo sin pisarse.
app.post('/api/saves/match-ledger', saveRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const userId = Number(auth.id);
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    return res.status(401).json({ error: 'La sesión no identifica una cuenta válida.' });
  }

  let incoming;
  try {
    incoming = normalizeMatchLedger(req.body?.ledger);
  } catch (err) {
    return res.status(400).json({ error: err.message || 'El registro de partidas no es válido.' });
  }

  let client;
  let transactionStarted = false;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    transactionStarted = true;
    const emptyLedger = JSON.stringify({ version: 1, legacy: {}, runs: {} });
    const inserted = await client.query(
      "INSERT INTO cloud_saves (user_id, save_slot, save_data) VALUES ($1, 'stats-ledger', $2::jsonb) ON CONFLICT (user_id, save_slot) DO NOTHING RETURNING user_id",
      [userId, emptyLedger]
    );
    const current = await client.query(
      "SELECT save_data FROM cloud_saves WHERE user_id = $1 AND save_slot = 'stats-ledger' FOR UPDATE",
      [userId]
    );
    if (!current.rows.length) throw new Error('No se pudo bloquear el registro de estadísticas.');
    let currentLedger;
    if (inserted.rowCount === 1) {
      // Migración de lectura única: el agregado anterior se conserva como base,
      // y a partir de aquí solo se suman registros de partidas identificadas.
      const legacy = await client.query(
        "SELECT save_data FROM cloud_saves WHERE user_id = $1 AND save_slot = 'stats' LIMIT 1",
        [userId]
      );
      currentLedger = normalizeMatchLedger({
        version: 1,
        legacy: legacy.rows[0]?.save_data?.stats || {},
        runs: {}
      });
    } else {
      currentLedger = normalizeMatchLedger(current.rows[0].save_data);
    }
    const merged = mergeMatchLedgers(currentLedger, incoming);
    await client.query(
      "UPDATE cloud_saves SET save_data = $2::jsonb, updated_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND save_slot = 'stats-ledger'",
      [userId, JSON.stringify(merged)]
    );
    await client.query('COMMIT');
    transactionStarted = false;
    return res.json({ success: true, ledger: merged });
  } catch (err) {
    if (client && transactionStarted) {
      try { await client.query('ROLLBACK'); } catch (_) { /* conservar el error original */ }
    }
    console.error('Error en /api/saves/match-ledger:', err.message);
    if (err instanceof RangeError) {
      return res.status(413).json({ error: err.message || 'El registro combinado supera el tamaño permitido.' });
    }
    return res.status(500).json({ error: 'No se pudieron fusionar las estadísticas.' });
  } finally {
    client?.release();
  }
});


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

app.get('/api/verified', (req, res) => {
  const nicks = String(process.env.VERIFIED_NICKS || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  res.json({ ids: [], nicks });
});

// Disponibilidad de un nombre ("name") o apodo ("nick") para un jugador
app.get('/api/identity/check', async (req, res) => {
  const field = String(req.query.field || '');
  const value = String(req.query.value || '').trim();
  const id = String(req.query.id || '');
  if (!['name', 'nick'].includes(field) || !value) return res.json({ available: false });
  if (!process.env.DATABASE_URL) return res.json({ available: true });
  try {
    const claim = await pool.query(
      'SELECT player_id FROM identity_claims WHERE field = $1 AND lower(value) = lower($2) LIMIT 1',
      [field, value]
    );
    if (claim.rows.length && claim.rows[0].player_id !== id) return res.json({ available: false });
    if (field === 'nick') {
      const acc = await pool.query('SELECT 1 FROM users WHERE lower(username) = lower($1) LIMIT 1', [value]);
      if (acc.rows.length) return res.json({ available: false });
    }
    res.json({ available: true });
  } catch (err) {
    res.status(500).json({ available: false });
  }
});

// Reclama nombre y apodo usando exclusivamente la identidad vinculada a la sesión.
app.post('/api/identity/claim', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;

  const fields = {};
  for (const field of ['name', 'nick']) {
    const value = String((req.body || {})[field] || '').trim();
    if (value.length > 40) return res.status(400).json({ success: false, error: 'Nombre demasiado largo.' });
    if (value) fields[field] = value;
  }
  if (!Object.keys(fields).length) {
    return res.status(400).json({ success: false, error: 'Falta el nombre o apodo.' });
  }

  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const account = await client.query(
      'SELECT player_id FROM users WHERE id = $1 FOR UPDATE',
      [auth.id]
    );
    const playerId = String(account.rows[0]?.player_id || '').trim();
    if (!playerId || !PLAYER_ID_RE.test(playerId)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, error: 'La cuenta no tiene un ID de jugador vinculado.' });
    }

    for (const [field, value] of Object.entries(fields)) {
      const taken = await client.query(
        'SELECT 1 FROM identity_claims WHERE field = $1 AND lower(value) = lower($2) AND player_id <> $3 LIMIT 1',
        [field, value, playerId]
      );
      if (taken.rows.length) {
        await client.query('ROLLBACK');
        return res.status(409).json({ success: false, error: 'Ese nombre o apodo ya está en uso.' });
      }
    }

    await client.query('DELETE FROM identity_claims WHERE player_id = $1', [playerId]);
    for (const [field, value] of Object.entries(fields)) {
      await client.query(
        'INSERT INTO identity_claims (player_id, field, value) VALUES ($1, $2, $3)',
        [playerId, field, value]
      );
    }
    await client.query('COMMIT');
    return res.json({ success: true });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error('Error en /api/identity/claim:', err.message);
    return res.status(500).json({ success: false });
  } finally {
    if (client) client.release();
  }
});

// ========================================================
// TIENDA (monedas y artículos). Los precios viven SOLO en el servidor.
// ========================================================
const SHOP_PRICES = {
  neon: 200, gold: 350, crimson: 250, toxic: 180, void: 400, ice: 180,
  nv_scope: 350
};
const SHOP_BANNERS = new Set(['default', 'neon', 'gold', 'crimson', 'toxic', 'void', 'ice']);
const DAILY_COINS = 100;

async function shopState(userId) {
  const u = await pool.query('SELECT coins, banner_id, daily_claim FROM users WHERE id = $1', [userId]);
  if (!u.rows.length) return null;
  const owned = await pool.query('SELECT item_id FROM shop_owned WHERE user_id = $1', [userId]);
  const today = new Date().toISOString().slice(0, 10);
  const claimed = u.rows[0].daily_claim ? new Date(u.rows[0].daily_claim).toISOString().slice(0, 10) === today : false;
  return {
    coins: u.rows[0].coins ?? 350,
    banner: u.rows[0].banner_id || 'default',
    owned: owned.rows.map((r) => r.item_id),
    dailyClaimedToday: claimed
  };
}

// Estado de la tienda del jugador (monedas, artículos, banner)
app.get('/api/shop/state', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const st = await shopState(auth.id);
    if (!st) return res.status(404).json({ error: 'Cuenta no encontrada.' });
    res.json(st);
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cargar la tienda.' });
  }
});

// Compra un artículo: el precio lo decide el servidor, no el navegador
app.post('/api/shop/buy', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const itemId = String((req.body || {}).itemId || '');
  const price = SHOP_PRICES[itemId];
  if (price === undefined) return res.status(400).json({ error: 'Ese artículo no está en la tienda.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    // Serializa compras de la misma cuenta para impedir doble cobro por solicitudes simultáneas.
    const account = await client.query('SELECT coins FROM users WHERE id = $1 FOR UPDATE', [auth.id]);
    if (!account.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Cuenta no encontrada.' });
    }
    const owned = await client.query('SELECT 1 FROM shop_owned WHERE user_id = $1 AND item_id = $2', [auth.id, itemId]);
    if (owned.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ya tienes este artículo.' });
    }
    if (Number(account.rows[0].coins) < price) {
      await client.query('ROLLBACK');
      return res.status(402).json({ error: 'No tienes suficientes monedas.' });
    }
    const debit = await client.query(
      'UPDATE users SET coins = coins - $2 WHERE id = $1 RETURNING coins',
      [auth.id, price]
    );
    await client.query('INSERT INTO shop_owned (user_id, item_id) VALUES ($1, $2)', [auth.id, itemId]);
    await client.query('COMMIT');
    return res.json({ success: true, coins: debit.rows[0].coins, itemId });
  } catch (err) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) {}
    }
    return res.status(500).json({ error: 'No se pudo completar la compra.' });
  } finally {
    if (client) client.release();
  }
});

// Equipa un banner que ya es tuyo
app.post('/api/shop/equip', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const bannerId = String((req.body || {}).bannerId || 'default');
  if (!SHOP_BANNERS.has(bannerId)) return res.status(400).json({ error: 'Banner no válido.' });
  try {
    if (bannerId !== 'default') {
      const owned = await pool.query('SELECT 1 FROM shop_owned WHERE user_id = $1 AND item_id = $2', [auth.id, bannerId]);
      if (!owned.rows.length) return res.status(403).json({ error: 'No tienes ese banner.' });
    }
    await pool.query('UPDATE users SET banner_id = $2 WHERE id = $1', [auth.id, bannerId]);
    res.json({ success: true, banner: bannerId });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo equipar el banner.' });
  }
});

// Monedas diarias: una vez por día (fecha del servidor)
app.post('/api/shop/daily-claim', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const r = await pool.query(
      `UPDATE users SET coins = coins + $2, daily_claim = CURRENT_DATE
       WHERE id = $1 AND (daily_claim IS NULL OR daily_claim < CURRENT_DATE)
       RETURNING coins`,
      [auth.id, DAILY_COINS]
    );
    if (!r.rows.length) return res.status(409).json({ error: 'Ya reclamaste las monedas de hoy.' });
    res.json({ success: true, coins: r.rows[0].coins, added: DAILY_COINS });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo reclamar.' });
  }
});

// Solicitud de amistad (el usuario que envía se toma de la sesión; el destinatario es un apodo)
app.post('/api/friends/request', friendRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const to = String((req.body || {}).to || '').trim();
  if (!to) return res.status(400).json({ error: 'Falta el destinatario.' });
  if (to.length > 40) return res.status(400).json({ error: 'Destinatario no válido.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const sender = await client.query('SELECT username FROM users WHERE id = $1 LIMIT 1', [auth.id]);
    if (!sender.rows.length) {
      await client.query('ROLLBACK');
      return res.status(401).json({ error: 'La cuenta ya no está disponible.' });
    }
    const requesterName = String(sender.rows[0].username || '').trim();
    if (!requesterName) {
      await client.query('ROLLBACK');
      return res.status(401).json({ error: 'La cuenta no tiene un nombre válido.' });
    }
    const recipient = await client.query(
      'SELECT id, username FROM users WHERE lower(username) = lower($1) ORDER BY id LIMIT 2',
      [to]
    );
    if (!recipient.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'No existe ese jugador.' });
    }
    if (recipient.rows.length !== 1) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ese apodo no identifica una cuenta única.' });
    }
    const target = recipient.rows[0];
    if (Number(target.id) === Number(auth.id)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'No puedes agregarte a ti mismo.' });
    }
    // Serializa solicitudes entre el mismo par de cuentas para evitar duplicados simultáneos.
    const firstId = Math.min(Number(auth.id), Number(target.id));
    const secondId = Math.max(Number(auth.id), Number(target.id));
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [firstId, secondId]);
    const existing = await client.query(
      `SELECT status, from_name, to_name FROM friend_requests
       WHERE (from_user_id = $1 AND to_user_id = $2)
          OR (from_user_id = $2 AND to_user_id = $1)
       ORDER BY created_at DESC LIMIT 1`,
      [auth.id, target.id]
    );
    if (existing.rows.length) {
      const row = existing.rows[0];
      if (row.status === 'aceptada') {
        await client.query('COMMIT');
        return res.json({ success: true, status: 'aceptada' });
      }
      if (row.status === 'enviada') {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: row.from_name.toLowerCase() === String(requesterName).toLowerCase()
          ? 'Ya enviaste una solicitud a ese jugador.'
          : 'Ese jugador ya te envió una solicitud.' });
      }
    }
    await client.query(
      'INSERT INTO friend_requests (from_user_id, to_user_id, from_name, to_name, status) VALUES ($1, $2, $3, $4, \'enviada\')',
      [auth.id, target.id, requesterName, target.username]
    );
    await client.query('COMMIT');
    return res.json({ success: true, status: 'enviada' });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    return res.status(500).json({ error: 'No se pudo enviar la solicitud.' });
  } finally {
    if (client) client.release();
  }
});

// ========================================================
// CLANES (tabla real). Un jugador solo puede estar en un clan.
// ========================================================
const CLAN_KEYS_OK = /^[A-Za-z0-9_ -]{3,40}$/;
const CLAN_TAG_OK = /^[A-Za-z0-9]{2,6}$/;

app.get('/api/clans', async (req, res) => {
  if (!requireDB(res)) return;
  try {
    const r = await pool.query(`
      SELECT c.id, c.name, c.tag, c.level, c.max_members AS max, c.buff, c.description AS desc,
             (SELECT COUNT(*) FROM clan_members m WHERE m.clan_id = c.id)::int AS count,
             COALESCE((SELECT array_agg(u.username ORDER BY u.username) FROM clan_members m JOIN users u ON u.id = m.user_id WHERE m.clan_id = c.id), '{}') AS members
      FROM clans c ORDER BY c.created_at`);
    res.json({ clans: r.rows });
  } catch (err) {
    res.status(500).json({ error: 'No se pudieron cargar los clanes.' });
  }
});

app.post('/api/clans', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const b = req.body || {};
  const name = String(b.name || '').trim();
  const tag = String(b.tag || '').trim().toUpperCase();
  const desc = String(b.desc || '').trim().slice(0, 160);
  if (!CLAN_KEYS_OK.test(name)) return res.status(400).json({ error: 'El nombre del clan debe tener de 3 a 40 caracteres.' });
  if (!CLAN_TAG_OK.test(tag)) return res.status(400).json({ error: 'La etiqueta debe tener de 2 a 6 letras o números.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const inClan = await client.query('SELECT 1 FROM clan_members WHERE user_id = $1', [auth.id]);
    if (inClan.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ya perteneces a un clan. Sal de él primero.' });
    }
    const c = await client.query(
      'INSERT INTO clans (name, tag, leader_id, description) VALUES ($1, $2, $3, $4) RETURNING id',
      [name, tag, auth.id, desc]
    );
    await client.query('INSERT INTO clan_members (user_id, clan_id) VALUES ($1, $2)', [auth.id, c.rows[0].id]);
    await client.query('COMMIT');
    return res.status(201).json({ success: true, id: c.rows[0].id });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    return res.status(err.code === '23505' ? 409 : 500).json({ error: err.code === '23505' ? 'Ese nombre, etiqueta o membresía ya existe.' : 'No se pudo crear el clan.' });
  } finally {
    if (client) client.release();
  }
});

app.post('/api/clans/join', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const clanId = Number((req.body || {}).clanId);
  if (!Number.isSafeInteger(clanId) || clanId <= 0) return res.status(400).json({ error: 'Clan no válido.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    // Bloquear la fila del clan serializa las entradas y evita superar max_members.
    const clan = await client.query('SELECT id, max_members FROM clans WHERE id = $1 FOR UPDATE', [clanId]);
    if (!clan.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'El clan no existe.' });
    }
    const inClan = await client.query('SELECT 1 FROM clan_members WHERE user_id = $1', [auth.id]);
    if (inClan.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ya perteneces a un clan.' });
    }
    const count = await client.query('SELECT COUNT(*)::int AS total FROM clan_members WHERE clan_id = $1', [clanId]);
    if (count.rows[0].total >= clan.rows[0].max_members) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'El clan está lleno.' });
    }
    await client.query('INSERT INTO clan_members (user_id, clan_id) VALUES ($1, $2)', [auth.id, clanId]);
    await client.query('COMMIT');
    return res.json({ success: true, clanId });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    return res.status(err.code === '23505' ? 409 : 500).json({ error: err.code === '23505' ? 'Ya perteneces a un clan.' : 'No se pudo unir al clan.' });
  } finally {
    if (client) client.release();
  }
});

app.post('/api/clans/leave', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const r = await client.query('DELETE FROM clan_members WHERE user_id = $1 RETURNING clan_id', [auth.id]);
    if (!r.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'No perteneces a ningún clan.' });
    }
    // La limpieza ocurre dentro de la misma transacción que la salida.
    await client.query(
      'DELETE FROM clans c WHERE c.id = $1 AND NOT EXISTS (SELECT 1 FROM clan_members m WHERE m.clan_id = c.id)',
      [r.rows[0].clan_id]
    );
    await client.query('COMMIT');
    return res.json({ success: true });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    return res.status(500).json({ error: 'No se pudo salir del clan.' });
  } finally {
    if (client) client.release();
  }
});

app.get('/api/clans/mine', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const r = await pool.query('SELECT c.id, c.name, c.tag, c.level, c.buff, c.description AS desc FROM clan_members m JOIN clans c ON c.id = m.clan_id WHERE m.user_id = $1', [auth.id]);
    res.json({ clan: r.rows[0] || null });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cargar tu clan.' });
  }
});

// ========================================================
// AMIGOS: listar y responder solicitudes
// ========================================================
app.get('/api/friends', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const r = await pool.query(
      `SELECT COALESCE(sender.username, fr.from_name) AS from_name,
              COALESCE(recipient.username, fr.to_name) AS to_name,
              COALESCE(sender.player_id, '') AS from_id,
              COALESCE(recipient.player_id, '') AS to_id,
              fr.status
       FROM friend_requests fr
       LEFT JOIN users sender ON sender.id = fr.from_user_id
       LEFT JOIN users recipient ON recipient.id = fr.to_user_id
       WHERE fr.from_user_id = $1 OR fr.to_user_id = $1
       ORDER BY fr.created_at DESC LIMIT 200`, [auth.id]);
    res.json({ friends: r.rows });
  } catch (err) {
    res.status(500).json({ error: 'No se pudieron cargar los amigos.' });
  }
});

// Eliminar una amistad o solicitud: siempre se resuelve por IDs de cuenta, nunca por nombre ambiguo.
app.post('/api/friends/remove', friendRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const name = String((req.body || {}).name || '').trim();
  if (!name || name.length > 40) return res.status(400).json({ error: 'Jugador no válido.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const target = await client.query(
      'SELECT id FROM users WHERE lower(username) = lower($1) ORDER BY id LIMIT 2',
      [name]
    );
    if (target.rows.length !== 1) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'No se encontró una cuenta única para ese jugador.' });
    }
    const targetId = Number(target.rows[0].id);
    if (!Number.isSafeInteger(targetId) || targetId <= 0 || targetId === Number(auth.id)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'No puedes eliminar esa relación.' });
    }
    const removed = await removeFriendRelation(client, auth.id, targetId);
    await client.query('COMMIT');
    res.json({ success: true, removed: removed.rowCount || 0 });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    res.status(500).json({ error: 'No se pudo eliminar la amistad.' });
  } finally {
    if (client) client.release();
  }
});

app.post('/api/friends/respond', friendRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const from = String((req.body || {}).from || '');
  const accept = !!(req.body || {}).accept;
  try {
    const sender = await pool.query(
      'SELECT id FROM users WHERE lower(username) = lower($1) ORDER BY id LIMIT 2',
      [from]
    );
    if (sender.rows.length !== 1) {
      return res.status(404).json({ error: 'No hay una cuenta única para esa solicitud.' });
    }
    const r = await pool.query(
      `UPDATE friend_requests SET status = $3
       WHERE from_user_id = $1 AND to_user_id = $2 AND status = 'enviada' RETURNING id`,
      [sender.rows[0].id, auth.id, accept ? 'aceptada' : 'rechazada']);
    if (!r.rows.length) return res.status(404).json({ error: 'No hay solicitud pendiente de ese jugador.' });
    res.json({ success: true, status: accept ? 'aceptada' : 'rechazada' });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo responder.' });
  }
});

// ========================================================
// CORREO: 💰 Bolsa de Oro por correos (solo cuentas verificadas)
// ========================================================
app.get('/api/mail', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const u = await pool.query('SELECT gold, verified FROM users WHERE id = $1', [auth.id]);
    if (!u.rows.length) return res.status(404).json({ error: 'Cuenta no encontrada.' });
    const m = await pool.query(
      'SELECT id, subject, gold, claimed FROM mails WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50',
      [auth.id]
    );
    res.json({ gold: u.rows[0].gold | 0, verified: !!u.rows[0].verified, mails: m.rows });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cargar el correo.' });
  }
});

app.post('/api/mail/claim', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const id = Number((req.body || {}).id);
  if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Correo no válido.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    // Reclamo y abono forman una sola operación: nunca marcar como cobrado sin entregar el oro.
    const m = await client.query(
      'UPDATE mails SET claimed = true WHERE id = $1 AND user_id = $2 AND claimed = false RETURNING gold',
      [id, auth.id]
    );
    if (!m.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ese correo ya fue reclamado o no existe.' });
    }
    const added = Number(m.rows[0].gold) || 0;
    const u = await client.query('UPDATE users SET gold = gold + $1 WHERE id = $2 RETURNING gold', [added, auth.id]);
    if (!u.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Cuenta no encontrada.' });
    }
    await client.query('COMMIT');
    return res.json({ success: true, added, gold: u.rows[0].gold });
  } catch (err) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) {}
    }
    return res.status(500).json({ error: 'No se pudo reclamar.' });
  } finally {
    if (client) client.release();
  }
});

// ========================================================
// DATOS DEL JUGADOR (logros y progreso del navegador, solo claves permitidas)
// ========================================================
const USER_DATA_KEYS = new Set(['cloneXit.achv95.v1', 'cloneXit.friends.v1', 'cloneXit.skills.v1', 'cloneXit.profileExtra.v1', 'cloneXit.stash.v1']);

app.get('/api/data/:key', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const key = String(req.params.key || '');
  if (!USER_DATA_KEYS.has(key)) return res.status(400).json({ error: 'Clave no permitida.' });
  try {
    const r = await pool.query('SELECT value, updated_at FROM user_data WHERE user_id = $1 AND data_key = $2', [auth.id, key]);
    res.json({ value: r.rows[0] ? r.rows[0].value : null, updatedAt: r.rows[0] ? r.rows[0].updated_at : null });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cargar.' });
  }
});

app.put('/api/data/:key', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const key = String(req.params.key || '');
  if (!USER_DATA_KEYS.has(key)) return res.status(400).json({ error: 'Clave no permitida.' });
  const value = (req.body || {}).value;
  if (value === undefined) return res.status(400).json({ error: 'Falta el valor.' });
  if (JSON.stringify(value).length > 200000) return res.status(413).json({ error: 'Datos demasiado grandes.' });
  try {
    await pool.query(
      `INSERT INTO user_data (user_id, data_key, value, updated_at) VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
       ON CONFLICT (user_id, data_key) DO UPDATE SET value = EXCLUDED.value, updated_at = CURRENT_TIMESTAMP`,
      [auth.id, key, JSON.stringify(value)]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo guardar.' });
  }
});

app.get('/api/health', (req, res) => {
  const ready = dbReady && !!process.env.DATABASE_URL;
  res.status(ready ? 200 : 503).json({
    status: ready ? 'online' : 'degraded',
    database: ready ? 'ready' : 'unavailable',
    reason: ready ? null : (dbInitError || 'db_not_configured'),
    game: 'Dead Horizon Multiplayer Server',
    time: new Date()
  });
});

// ========================================================
// 5. MULTIJUGADOR POR SALAS (WEBSOCKETS)
//    Cada jugador entra a una sala-mundo. Movimiento, disparos y chat
//    solo llegan a los jugadores de esa sala.
// ========================================================
const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });
const clients = new Map();   // ws -> { id, username, room }
const rooms = new Map();     // code -> { code, host, members: Set<ws>, spectators: Set<ws>, watchers: Set<ws>, started, createdAt }
const MAX_SPECTATORS = 10;
const MAX_ROOM = 8;
const RECONNECT_GRACE_MS = 45_000;
const globalHistory = []; // últimos 50 mensajes del chat global

function roomCode() {
  const chars = PLAYER_ID_ALPHABET;
  let c;
  do {
    c = 'CX-' + Array.from(crypto.randomBytes(4), (x) => chars[x % chars.length]).join('');
  } while (rooms.has(c));
  return c;
}

function sendTo(ws, data) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
}

function roomMembers(room, exclude = null) {
  return Array.from(room.members).filter((w) => w !== exclude).map((w) => clients.get(w)).filter(Boolean);
}

function broadcastRoom(room, data, exclude = null) {
  const payload = JSON.stringify(data);
  for (const w of room.members) {
    if (w !== exclude && w.readyState === WebSocket.OPEN) w.send(payload);
  }
}

function broadcastRoomUpdate(room) {
  const members = roomMembers(room);
  const names = members.map((p) => p.username);
  const hostMe = members.find((p) => p.id === room.host && !p.disconnectedAt);
  broadcastRoom(room, {
    type: 'room_update', code: room.code,
    host: hostMe ? hostMe.username : '',
    hostId: hostMe ? hostMe.id : null,
    players: names,
    state: buildRoomSnapshot(room, clients)
  });
}

function leaveRoom(ws) {
  const me = clients.get(ws);
  if (!me || !me.room) return;
  const room = rooms.get(me.room);
  me.room = null;
  if (!room) return;
  room.members.delete(ws);
  room.spectators.delete(ws);
  room.watchers.delete(ws);
  if (room.members.size === 0) {
    for (const w of Array.from(room.spectators)) {
      const c = clients.get(w);
      if (c) c.spectating = null;
      sendTo(w, { type: 'spectate_ended', reason: 'room_closed' });
    }
    room.spectators.clear();
    rooms.delete(room.code);
  } else {
    room.revision = (Number(room.revision) || 0) + 1;
    updateZombieStream(room);
    room.host = electRoomHost(room, clients, room.host);
    broadcastRoom(room, { type: 'player_left', id: me.id });
    sendSpectators(room, { type: 'player_left', id: me.id });
    broadcastRoomUpdate(room);
  }
}

function roomPlayers(room) {
  return roomMembers(room).map((p) => ({
    id: p.id, username: p.username,
    x: Number.isFinite(p.x) ? p.x : 0,
    y: Number.isFinite(p.y) ? p.y : 0,
    z: Number.isFinite(p.z) ? p.z : 16,
    yaw: Number.isFinite(p.yaw) ? p.yaw : 0,
    action: 'idle',
    health: typeof p.health === 'number' ? p.health : 100,
    connected: !p.disconnectedAt
  }));
}

// ---------- modo espectador ----------
// spectators: cuentas que ven la partida desde fuera (no cuentan como jugadores).
// watchers: quienes necesitan ver los infectados del otro jugador (espectadores y jugadores caídos).
function sendSpectators(room, data) {
  if (!room || !room.spectators || room.spectators.size === 0) return;
  const payload = JSON.stringify(data);
  for (const w of room.spectators) if (w.readyState === WebSocket.OPEN) w.send(payload);
}

function updateZombieStream(room) {
  const on = room.watchers.size > 0;
  if (room._stream === on) return;
  room._stream = on;
  broadcastRoom(room, { type: 'spec_stream', on });
}

function stopSpectating(ws, reason = 'stop', notify = true) {
  const me = clients.get(ws);
  if (!me || !me.spectating) return;
  const room = rooms.get(me.spectating);
  me.spectating = null;
  if (room) {
    room.spectators.delete(ws);
    room.watchers.delete(ws);
    updateZombieStream(room);
  }
  if (notify) sendTo(ws, { type: 'spectate_ended', reason });
}

function joinRoom(ws, room) {
  const me = clients.get(ws);
  if (!me || !room || rooms.get(room.code) !== room) return false;
  // Repetir la entrada a la misma sala no debe borrar la sala si el jugador era el último miembro.
  if (me.room === room.code && room.members.has(ws)) {
    const players = roomPlayers(room);
    const hostMe = roomMembers(room).find((p) => p.id === room.host);
    const snapshot = buildRoomSnapshot(room, clients);
    sendTo(ws, { type: 'room_joined', code: room.code, host: hostMe ? hostMe.username : me.username, hostId: room.host, players: players.map((p) => p.username), selfId: me.id, state: snapshot });
    sendTo(ws, { type: 'init', selfId: me.id, players: players.filter((p) => p.id !== me.id), room: snapshot });
    return true;
  }
  leaveRoom(ws);
  // Si la salida anterior cerró esta misma sala, nunca insertar en una referencia huérfana.
  if (rooms.get(room.code) !== room) return false;
  room.members.add(ws);
  me.room = room.code;
  me.roomJoinedAt = Date.now();
  me.disconnectedAt = null;
  if (!Number.isSafeInteger(room.revision)) room.revision = 0;
  room.revision += 1;
  const players = roomPlayers(room);
  const hostMe = roomMembers(room).find((p) => p.id === room.host);
  const snapshot = buildRoomSnapshot(room, clients);
  sendTo(ws, { type: 'room_joined', code: room.code, host: hostMe ? hostMe.username : me.username, hostId: room.host, players: players.map((p) => p.username), selfId: me.id, state: snapshot });
  sendTo(ws, { type: 'init', selfId: me.id, players: players.filter((p) => p.id !== me.id), room: snapshot });
  const joinedPayload = { type: 'player_joined', player: {
    id: me.id, username: me.username,
    x: Number.isFinite(me.x) ? me.x : 0,
    y: Number.isFinite(me.y) ? me.y : 0,
    z: Number.isFinite(me.z) ? me.z : 16,
    yaw: Number.isFinite(me.yaw) ? me.yaw : 0,
    action: 'idle',
    health: Number.isFinite(me.health) ? Math.max(0, Math.min(100, me.health)) : 100,
    seq: Number.isSafeInteger(me.stateSeq) ? me.stateSeq : 0,
    connected: true
  } };
  broadcastRoom(room, joinedPayload, ws);
  sendSpectators(room, joinedPayload);
  if (room.watchers.size > 0) sendTo(ws, { type: 'spec_stream', on: true });
  broadcastRoomUpdate(room);
  return true;
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  const id = 'p_' + crypto.randomBytes(4).toString('hex');
  clients.set(ws, { id, username: 'Superviviente', room: null, friends: new Set(), x: 0, y: 0, z: 16, yaw: 0 });
  sendTo(ws, { type: 'init', selfId: id, players: [] });

  ws.on('message', async (message) => {
    let msg;
    try { msg = JSON.parse(message); } catch (e) { return; }
    const me = clients.get(ws);
    if (!me) return;
    if (!me.joined && msg.type !== 'join' && msg.type !== 'ping') return;

    if (msg.type === 'join') {
      // Una conexión solo puede fijar su identidad una vez.
      if (me.joined) return;
      const suppliedToken = String(msg.token || '').trim();
      if (suppliedToken) {
        try {
          if (!dbReady) throw new Error('Database unavailable');
          const identity = await resolveSocketIdentity(suppliedToken, {
            verify: (token) => jwt.verify(token, JWT_SECRET),
            findUser: async (accountId) => {
              const result = await pool.query(
                'SELECT id, username FROM users WHERE id = $1 LIMIT 1',
                [accountId]
              );
              return result.rows[0] || null;
            }
          });
          if (clients.get(ws) !== me || ws.readyState !== WebSocket.OPEN) return;
          me.accountId = identity.accountId;
          me.username = identity.username;
          me.authenticated = true;
        } catch (e) {
          sendTo(ws, { type: 'auth_error', error: 'Sesión no válida. Vuelve a iniciar sesión.' });
          ws.close(4001, 'Invalid authentication');
          return;
        }
      } else {
        // Los invitados no pueden elegir el nombre de una cuenta existente.
        me.username = 'Invitado_' + me.id.slice(-6);
        me.authenticated = false;
      }
      me.joined = true;
      me.avatar = String(msg.avatar || me.avatar || '').slice(0, 16);
      const resumed = me.authenticated
        ? rebindDisconnectedSession({ socket: ws, client: me, clients, rooms, now: Date.now() })
        : null;
      sendTo(ws, { type: 'global_history', messages: globalHistory });
      if (resumed && resumed.room) {
        const room = resumed.room;
        const snapshot = buildRoomSnapshot(room, clients);
        const players = roomPlayers(room);
        const hostMe = roomMembers(room).find((p) => p.id === room.host && !p.disconnectedAt);
        sendTo(ws, { type: 'room_joined', code: room.code, host: hostMe ? hostMe.username : '', hostId: room.host, players: players.map((p) => p.username), selfId: me.id, resumed: true, state: snapshot });
        sendTo(ws, { type: 'init', selfId: me.id, players: players.filter((p) => p.id !== me.id), room: snapshot });
        broadcastRoom(room, { type: 'player_reconnected', id: me.id, username: me.username, state: snapshot }, ws);
        broadcastRoomUpdate(room);
      }
      return;
    }

    // ---------- chat global ----------
    if (msg.type === 'global_chat') {
      const text = String(msg.text || '').trim().slice(0, 200);
      if (!text) return;
      const entry = { username: me.username, avatar: me.avatar, text, ts: Date.now() };
      globalHistory.push(entry);
      if (globalHistory.length > 50) globalHistory.shift();
      const payload = JSON.stringify({ type: 'global_chat', ...entry });
      for (const w of clients.keys()) {
        if (w.readyState === WebSocket.OPEN) w.send(payload);
      }
      return;
    }

    // ---------- mensajes privados (guardados; notifican si está conectado) ----------
    if (msg.type === 'dm') {
      if (!me.authenticated || !Number.isSafeInteger(Number(me.accountId))) {
        return sendTo(ws, { type: 'dm_error', error: 'Inicia sesión para enviar mensajes privados.' });
      }
      const to = String(msg.to || '').trim().slice(0, 40);
      const text = String(msg.text || '').trim().slice(0, 300);
      if (!to || !text) return;
      let recipient;
      try {
        const lookup = await pool.query(
          'SELECT id, username FROM users WHERE lower(username) = lower($1) LIMIT 2',
          [to]
        );
        if (lookup.rows.length !== 1) {
          return sendTo(ws, { type: 'dm_error', error: lookup.rows.length ? 'El nombre del destinatario no es único.' : 'No existe ese jugador.' });
        }
        recipient = lookup.rows[0];
        if (Number(recipient.id) === Number(me.accountId)) {
          return sendTo(ws, { type: 'dm_error', error: 'No puedes escribirte a ti mismo.' });
        }
        await pool.query(
          'INSERT INTO direct_messages (from_user_id, to_user_id, from_name, to_name, text) VALUES ($1, $2, $3, $4, $5)',
          [me.accountId, recipient.id, me.username, recipient.username, text]
        );
      } catch (err) {
        return sendTo(ws, { type: 'dm_error', error: 'No se pudo guardar el mensaje.' });
      }
      const entry = { type: 'dm', from: me.username, avatar: me.avatar, to: recipient.username, text, ts: Date.now() };
      let delivered = false;
      for (const [w, c] of clients) {
        if (Number(c.accountId) === Number(recipient.id) && c.authenticated && w.readyState === WebSocket.OPEN) {
          w.send(JSON.stringify(entry));
          delivered = true;
        }
      }
      sendTo(ws, { ...entry, delivered });
      return;
    }

    if (msg.type === 'dm_history') {
      const other = String(msg.with || '').trim().slice(0, 40);
      if (!me.authenticated || !other || !process.env.DATABASE_URL) {
        return sendTo(ws, { type: 'dm_history', with: other, messages: [] });
      }
      try {
        const lookup = await pool.query(
          'SELECT id, username FROM users WHERE lower(username) = lower($1) LIMIT 2',
          [other]
        );
        if (lookup.rows.length !== 1) {
          return sendTo(ws, { type: 'dm_error', error: 'No se encontró una cuenta única para esa conversación.' });
        }
        const otherId = Number(lookup.rows[0].id);
        const r = await pool.query(
          `SELECT from_name, to_name, text, created_at FROM direct_messages
           WHERE (from_user_id = $1 AND to_user_id = $2)
              OR (from_user_id = $2 AND to_user_id = $1)
           ORDER BY created_at DESC LIMIT 50`,
          [me.accountId, otherId]
        );
        sendTo(ws, { type: 'dm_history', with: other, messages: r.rows.reverse().map((x) => ({
          from: x.from_name, to: x.to_name, text: x.text, ts: new Date(x.created_at).getTime()
        })) });
      } catch (err) {
        sendTo(ws, { type: 'dm_error', error: 'No se pudo cargar la conversación.' });
      }
      return;
    }

    if (msg.type === 'room_list') {
      const list = Array.from(rooms.values())
        .filter((r) => r.members.size > 0)
        .map((r) => ({ code: r.code, count: r.members.size, names: roomMembers(r).map((p) => p.username).slice(0, 8) }));
      sendTo(ws, { type: 'room_list', rooms: list });
      return;
    }

    if (msg.type === 'room_create') {
      const room = { code: roomCode(), host: me.id, members: new Set(), spectators: new Set(), watchers: new Set(), started: false, revision: 1, zombies: [], zombieSeq: 0, zombieUpdatedAt: 0, createdAt: Date.now() };
      rooms.set(room.code, room);
      joinRoom(ws, room);
      return;
    }

    if (msg.type === 'room_join') {
      const code = String(msg.code || '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) return sendTo(ws, { type: 'room_error', error: 'Esa sala no existe o ya se cerró.' });
      const admission = checkRoomAdmission(
        Array.from(room.members, (memberWs) => [memberWs, clients.get(memberWs)]),
        { socket: ws, accountId: me.accountId, authenticated: me.authenticated },
        MAX_ROOM
      );
      if (admission.reason === 'duplicate_account') {
        return sendTo(ws, { type: 'room_error', error: 'Esta cuenta ya tiene una sesión dentro de esa sala.' });
      }
      if (admission.reason === 'full') return sendTo(ws, { type: 'room_error', error: 'La sala está llena.' });
      if (!joinRoom(ws, room)) return sendTo(ws, { type: 'room_error', error: 'La sala cambió mientras intentabas entrar. Actualiza la lista.' });
      return;
    }

    if (msg.type === 'room_leave') {
      leaveRoom(ws);
      sendTo(ws, { type: 'room_left' });
      return;
    }

    // ---------- ver la partida de un amigo en vivo ----------
    // Lista de amigos del jugador (solo nombres): sirve para decidir quién puede verle la partida
    if (msg.type === 'set_friends') {
      const names = Array.isArray(msg.names) ? msg.names : [];
      me.friends = new Set(names.slice(0, 300).map((n) => String(n || '').trim().toLowerCase()).filter(Boolean));
      return;
    }

    if (msg.type === 'spectate_friend') {
      const wanted = String(msg.target || '').trim().toLowerCase();
      if (!wanted) return;
      if (!me.authenticated || !Number.isSafeInteger(Number(me.accountId))) {
        return sendTo(ws, { type: 'spectate_error', error: 'Inicia sesión para usar el modo espectador.' });
      }
      if (wanted === me.username.toLowerCase()) return sendTo(ws, { type: 'spectate_error', error: 'No puedes verte a ti mismo.' });
      const matches = [];
      for (const [w, c] of clients) {
        if (w !== ws && c.username.toLowerCase() === wanted && c.room && c.authenticated) matches.push([w, c]);
      }
      if (matches.length !== 1) {
        return sendTo(ws, { type: 'spectate_error', error: matches.length ? 'Hay varias cuentas con ese nombre; no se puede identificar al jugador.' : 'Ese jugador no está en una partida ahora.' });
      }
      const [targetWs, target] = matches[0];
      const troom = rooms.get(target.room);
      if (!troom) return sendTo(ws, { type: 'spectate_error', error: 'Ese jugador no está en una partida ahora.' });
      // La autorización se consulta en la base de datos; no se confía en la lista enviada por el navegador.
      try {
        const friendship = await pool.query(
          `SELECT 1 FROM friend_requests
           WHERE status = 'aceptada'
             AND ((from_user_id = $1 AND to_user_id = $2)
               OR (from_user_id = $2 AND to_user_id = $1))
           LIMIT 1`,
          [target.accountId, me.accountId]
        );
        if (!friendship.rows.length) {
          return sendTo(ws, { type: 'spectate_error', error: 'Solo puedes ver partidas de jugadores que sean tus amigos.' });
        }
        // Revalidar ambos sockets después del await para no adjuntar conexiones cerradas o movidas.
        if (clients.get(ws) !== me || ws.readyState !== WebSocket.OPEN ||
            clients.get(targetWs) !== target || target.room !== troom.code ||
            rooms.get(troom.code) !== troom) return;
      } catch (err) {
        return sendTo(ws, { type: 'spectate_error', error: 'No se pudo verificar la amistad.' });
      }
      if (!troom.started) return sendTo(ws, { type: 'spectate_error', error: 'Su partida todavía no empezó.' });
      if (troom.spectators.size >= MAX_SPECTATORS) return sendTo(ws, { type: 'spectate_error', error: 'Ya hay demasiados espectadores en esa partida.' });
      stopSpectating(ws, 'switch', false);
      leaveRoom(ws);
      troom.spectators.add(ws);
      troom.watchers.add(ws);
      me.spectating = troom.code;
      sendTo(ws, { type: 'spectate_started', code: troom.code, target: target.username, targetId: target.id, players: roomPlayers(troom) });
      sendTo(targetWs, { type: 'spectated_by', username: me.username });
      updateZombieStream(troom);
      return;
    }

    if (msg.type === 'spectate_stop') {
      stopSpectating(ws, 'stop');
      return;
    }

    const room = me.room ? rooms.get(me.room) : null;
    if (!room) return; // sin sala no hay sincronización

    // Solo el anfitrión puede publicar el estado autoritativo de infectados.
    // El servidor valida y conserva la última instantánea para entradas y reconexiones.
    if (msg.type === 'zombie_state') {
      const accepted = acceptHostZombieSnapshot(room, me.id, msg.z, Date.now());
      if (!accepted) return;
      broadcastRoom(room, {
        type: 'zombie_state', hostId: me.id, seq: accepted.seq, z: accepted.zombies
      }, ws);
      return;
    }

    // Un jugador caído pide ver los infectados del compañero al que observa
    if (msg.type === 'spec_watch') {
      if (msg.on) room.watchers.add(ws); else room.watchers.delete(ws);
      updateZombieStream(room);
      return;
    }

    // Instantánea de infectados cercanos (solo se reenvía a quien la pidió)
    if (msg.type === 'spec_zombies') {
      if (!room.watchers.size || !Array.isArray(msg.z)) return;
      const payload = JSON.stringify({ type: 'spec_zombies', id: me.id, z: msg.z.slice(0, 40) });
      for (const w of room.watchers) if (w !== ws && w.readyState === WebSocket.OPEN) w.send(payload);
      return;
    }

    // Iniciar partida: avisa a todos los de la sala (aunque sea un solo jugador)
    if (msg.type === 'room_start') {
      if (room.host !== me.id || me.disconnectedAt) {
        return sendTo(ws, { type: 'room_error', error: 'Solo el anfitrión actual puede iniciar la partida.' });
      }
      room.started = true;
      room.revision = (Number(room.revision) || 0) + 1;
      const state = buildRoomSnapshot(room, clients);
      broadcastRoom(room, { type: 'room_started', code: room.code, by: me.username, members: roomMembers(room).map((p) => p.username), state });
      return;
    }

    if (msg.type === 'move') {
      const coords = [msg.x, msg.y, msg.z, msg.yaw];
      if (!coords.every((v) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 100000)) return;
      me.x = msg.x; me.y = msg.y; me.z = msg.z; me.yaw = msg.yaw;
      me.stateSeq = Number.isSafeInteger(me.stateSeq) ? me.stateSeq + 1 : 1;
      if (typeof msg.health === 'number' && Number.isFinite(msg.health)) me.health = Math.max(0, Math.min(100, msg.health));
      const action = typeof msg.action === 'string' ? msg.action.slice(0, 24) : 'idle';
      const movedPayload = { type: 'player_moved', id: me.id, seq: me.stateSeq, x: me.x, y: me.y, z: me.z, yaw: me.yaw, action, health: me.health };
      broadcastRoom(room, movedPayload, ws);
      sendSpectators(room, movedPayload);
      return;
    }

    if (msg.type === 'shoot') {
      const validVector = (v) => v && typeof v === 'object' &&
        ['x', 'y', 'z'].every((k) => typeof v[k] === 'number' && Number.isFinite(v[k]) && Math.abs(v[k]) <= 100000);
      if (!validVector(msg.origin) || !validVector(msg.direction)) return;
      broadcastRoom(room, {
        type: 'player_shoot', id: me.id, origin: msg.origin,
        direction: msg.direction, weapon: String(msg.weapon || '').slice(0, 40)
      }, ws);
      return;
    }

    // Clanes: chat y aviso de guerra llegan a todos los jugadores conectados
    if (msg.type === 'clan_chat') {
      // solo llega a los miembros del mismo clan (según la base de datos)
      let allowed = new Set();
      try {
        if (process.env.DATABASE_URL && me.accountId) {
          const r = await pool.query(
            `SELECT u.username FROM clan_members m
             JOIN clan_members m2 ON m2.clan_id = m.clan_id
             JOIN users u ON u.id = m2.user_id
             WHERE m.user_id = $1`, [me.accountId]);
          allowed = new Set(r.rows.map((x) => String(x.username).toLowerCase()));
        }
      } catch (e) { /* sin clan */ }
      if (!allowed.size) return;
      const out = JSON.stringify({ ...msg, from: me.username, user: me.username });
      for (const [w, c] of clients) {
        if (w !== ws && w.readyState === WebSocket.OPEN && allowed.has(String(c.username).toLowerCase())) w.send(out);
      }
      return;
    }
    if (msg.type === 'clan_war_start') {
      const out = JSON.stringify({ ...msg, user: me.username });
      for (const w of clients.keys()) if (w !== ws && w.readyState === WebSocket.OPEN) w.send(out);
      return;
    }
    // Logros públicos: se reenvían a la sala
    if (msg.type === 'achievements') {
      const vr = me.room ? rooms.get(me.room) : null;
      if (vr) broadcastRoom(vr, { type: 'achievements', from: me.username, payload: msg.payload }, ws);
      return;
    }

    // Invitaciones de dúo: el servidor valida amistad y presencia en la misma sala.
    if (msg.type === 'duo_invite') {
      const room = me.room ? rooms.get(me.room) : null;
      if (!me.authenticated || !room || !dbReady) {
        sendTo(ws, { type: 'duo_invite_error', error: 'Debes estar conectado a una sala con tu cuenta para invitar.' });
        return;
      }
      const recipient = findUniqueSocketRecipient(
        Array.from(room.members, (memberWs) => [memberWs, clients.get(memberWs)]),
        { sender: ws, targetUsername: String(msg.to || ''), openState: WebSocket.OPEN }
      );
      if (!recipient) {
        sendTo(ws, { type: 'duo_invite_error', error: 'Ese amigo no está conectado en esta sala.' });
        return;
      }
      const [targetWs, target] = recipient;
      if (!target.authenticated || !Number.isSafeInteger(Number(target.accountId))) {
        sendTo(ws, { type: 'duo_invite_error', error: 'El amigo debe entrar con su cuenta.' });
        return;
      }
      try {
        const friendship = await pool.query(
          `SELECT id FROM friend_requests
           WHERE status = 'aceptada'
             AND ((from_user_id = $1 AND to_user_id = $2)
               OR (from_user_id = $2 AND to_user_id = $1))
           LIMIT 1`,
          [me.accountId, target.accountId]
        );
        if (!friendship.rows.length) {
          sendTo(ws, { type: 'duo_invite_error', error: 'Solo puedes invitar a amigos que hayan aceptado tu solicitud.' });
          return;
        }
        if (clients.get(ws) !== me || clients.get(targetWs) !== target ||
            ws.readyState !== WebSocket.OPEN || targetWs.readyState !== WebSocket.OPEN ||
            me.room !== target.room) return;
        sendTo(targetWs, {
          type: 'duo_invite',
          from: me.username,
          to: target.username,
          accepted: !!msg.accepted
        });
      } catch (_) {
        sendTo(ws, { type: 'duo_invite_error', error: 'No se pudo validar la amistad. Inténtalo de nuevo.' });
      }
      return;
    }

    // Chat de voz (WebRTC): solo se reenvía la señalización entre jugadores de la MISMA sala
    if (msg.type === 'rtc_signal') {
      const vroom = me.room ? rooms.get(me.room) : null;
      if (!vroom) return;
      if (JSON.stringify(msg.data || {}).length > 8000) return;
      const recipient = findUniqueSocketRecipient(
        Array.from(vroom.members, (w) => [w, clients.get(w)]),
        {
          sender: ws,
          targetId: String(msg.toId || ''),
          targetUsername: String(msg.to || ''),
          openState: WebSocket.OPEN
        }
      );
      if (!recipient) return;
      const [targetWs] = recipient;
      sendTo(targetWs, { type: 'rtc_signal', from: me.username, fromId: me.id, data: msg.data });
      return;
    }

    // Regalos de inventario: solo el destinatario de esta misma sala los recibe.
    if (msg.type === 'ammo_gift' || msg.type === 'heal_gift') {
      const targetId = typeof msg.targetId === 'string' ? msg.targetId.slice(0, 80) : '';
      const targetWs = Array.from(room.members).find((memberWs) => {
        const member = clients.get(memberWs);
        return member && member.id === targetId && !member.disconnectedAt;
      });
      if (!targetWs || targetWs === ws) return;
      if (msg.type === 'ammo_gift') {
        const ammoType = ['ammo_pistol', 'ammo_rifle'].includes(msg.ammoType) ? msg.ammoType : null;
        const qty = Number(msg.qty);
        const allowedQty = ammoType === 'ammo_pistol' ? 8 : ammoType === 'ammo_rifle' ? 15 : 0;
        if (!ammoType || qty !== allowedQty) return;
        sendTo(targetWs, { type: 'ammo_gift', id: me.id, from: me.username, ammoType, qty });
      } else {
        const hp = Number(msg.hp);
        if (hp !== 30 && hp !== 65) return;
        sendTo(targetWs, { type: 'heal_gift', id: me.id, from: me.username, hp });
      }
      return;
    }

    // Avisos visuales y tácticos: se reenvían al resto de la sala.
    if (['beacon_flare','radar_ping','tactical_ping','team_emote','vehicle_horn','zombie_eliminated'].includes(msg.type)) {
      broadcastRoom(room, { ...msg, id: me.id, username: me.username }, ws);
      return;
    }

    // Revivir compañeros caídos
    if (msg.type === 'set_profile') {
      me.avatar = String(msg.avatar || '').slice(0, 16);
      return;
    }
    if (msg.type === 'revive_downed' || msg.type === 'revive_up') {
      broadcastRoom(room, { type: msg.type, id: me.id, username: me.username, x: Number(msg.x) || 0, z: Number(msg.z) || 0 }, ws);
      return;
    }
    if (msg.type === 'revive_do') {
      const target = roomMembers(room).find((p) => p.username === String(msg.target || ''));
      if (!target) return;
      for (const w of room.members) {
        if (clients.get(w) === target) sendTo(w, { type: 'revive_do', by: me.username });
      }
      broadcastRoom(room, { type: 'revive_up', id: target.id, username: target.username }, ws);
      return;
    }

    if (msg.type === 'chat') {
      const text = String(msg.text || '').trim().slice(0, 120);
      if (!text) return;
      broadcastRoom(room, { type: 'chat_msg', id: me.id, username: me.username, avatar: me.avatar, text });
      return;
    }
  });

  ws.on('close', () => {
    const disconnected = clients.get(ws);
    stopSpectating(ws, 'close', false);
    if (disconnected && disconnected.authenticated && disconnected.room) {
      const room = rooms.get(disconnected.room);
      if (room && room.members.has(ws)) {
        disconnected.disconnectedAt = Date.now();
        room.watchers.delete(ws);
        disconnected.reconnectTimer = setTimeout(() => {
          if (clients.get(ws) !== disconnected || !disconnected.disconnectedAt) return;
          leaveRoom(ws);
          clients.delete(ws);
        }, RECONNECT_GRACE_MS);
        disconnected.reconnectTimer.unref?.();
        room.host = electRoomHost(room, clients, room.host);
        room.revision = (Number(room.revision) || 0) + 1;
        broadcastRoom(room, { type: 'player_disconnected', id: disconnected.id, username: disconnected.username, reconnectWindowMs: RECONNECT_GRACE_MS });
        broadcastRoomUpdate(room);
        return;
      }
    }
    leaveRoom(ws);
    clients.delete(ws);
  });
});

server.listen(port, () => {
  console.log(`Servidor Multijugador y API Dead Horizon activo en puerto ${port}`);
});

          THEN (EXCLUDED.save_data #>> '{horde,wave}')::numeric ELSE 0 END,
        CASE WHEN COALESCE(EXCLUDED.save_data #>> '{stats,kills}', '') ~ '^[0-9]+
      RETURNING user_id
    `, [auth.id, slot, serialized, incomingUpdatedAt]);
    if (r.rowCount === 0) {
      const exists = await pool.query('SELECT 1 FROM users WHERE id = $1', [auth.id]);
      if (!exists.rows.length) return res.status(404).json({ error: 'La cuenta ya no existe.' });
      return res.status(409).json({ error: 'Existe una partida más reciente en la nube. Se conservaron esos datos.' });
    }
    res.json({ success: true, message: 'Partida sincronizada en Neon Cloud.' });
  } catch (err) {
    console.error('Error en /api/saves/cloud-save:', err.message);
    res.status(500).json({ error: 'No se pudo guardar en la nube. Intenta de nuevo.' });
  }
});

// Caché en memoria para búsquedas instantáneas (TTL: 45 segundos)
const userSearchCache = new Map();

// Buscar si una cuenta existe por nombre o ID antes de agregarla (optimizado e indexado)
app.get('/api/users/search', async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.json({ found: false });
  const key = q.toLowerCase();
  const cached = userSearchCache.get(key);
  if (cached && Date.now() < cached.exp) {
    res.setHeader('X-Cache', 'HIT');
    return res.json(cached.data);
  }
  if (!process.env.DATABASE_URL) return res.json({ found: true, user: { nick: q, id: null } });
  try {
    const r = await pool.query(
      'SELECT id, username, player_id, created_at FROM users WHERE lower(username) = $1 OR lower(player_id) = $1 LIMIT 1',
      [key]
    );
    let data;
    if (!r.rows.length) {
      data = { found: false };
    } else {
      const u = r.rows[0];
      data = { found: true, user: { nick: u.username, id: u.player_id || ('CX-' + u.id), createdAt: u.created_at } };
    }
    userSearchCache.set(key, { data, exp: Date.now() + 45000 });
    if (userSearchCache.size > 200) {
      const oldest = userSearchCache.keys().next().value;
      userSearchCache.delete(oldest);
    }
    res.setHeader('X-Cache', 'MISS');
    return res.json(data);
  } catch (err) {
    return res.status(500).json({ error: 'Error al buscar usuario.' });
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
// Sincronización acumulativa de estadísticas por partida.
// El bloqueo de fila hace que dos dispositivos puedan fusionar en paralelo sin pisarse.
app.post('/api/saves/match-ledger', saveRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const userId = Number(auth.id);
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    return res.status(401).json({ error: 'La sesión no identifica una cuenta válida.' });
  }

  let incoming;
  try {
    incoming = normalizeMatchLedger(req.body?.ledger);
  } catch (err) {
    return res.status(400).json({ error: err.message || 'El registro de partidas no es válido.' });
  }

  let client;
  let transactionStarted = false;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    transactionStarted = true;
    const emptyLedger = JSON.stringify({ version: 1, legacy: {}, runs: {} });
    const inserted = await client.query(
      "INSERT INTO cloud_saves (user_id, save_slot, save_data) VALUES ($1, 'stats-ledger', $2::jsonb) ON CONFLICT (user_id, save_slot) DO NOTHING RETURNING user_id",
      [userId, emptyLedger]
    );
    const current = await client.query(
      "SELECT save_data FROM cloud_saves WHERE user_id = $1 AND save_slot = 'stats-ledger' FOR UPDATE",
      [userId]
    );
    if (!current.rows.length) throw new Error('No se pudo bloquear el registro de estadísticas.');
    let currentLedger;
    if (inserted.rowCount === 1) {
      // Migración de lectura única: el agregado anterior se conserva como base,
      // y a partir de aquí solo se suman registros de partidas identificadas.
      const legacy = await client.query(
        "SELECT save_data FROM cloud_saves WHERE user_id = $1 AND save_slot = 'stats' LIMIT 1",
        [userId]
      );
      currentLedger = normalizeMatchLedger({
        version: 1,
        legacy: legacy.rows[0]?.save_data?.stats || {},
        runs: {}
      });
    } else {
      currentLedger = normalizeMatchLedger(current.rows[0].save_data);
    }
    const merged = mergeMatchLedgers(currentLedger, incoming);
    await client.query(
      "UPDATE cloud_saves SET save_data = $2::jsonb, updated_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND save_slot = 'stats-ledger'",
      [userId, JSON.stringify(merged)]
    );
    await client.query('COMMIT');
    transactionStarted = false;
    return res.json({ success: true, ledger: merged });
  } catch (err) {
    if (client && transactionStarted) {
      try { await client.query('ROLLBACK'); } catch (_) { /* conservar el error original */ }
    }
    console.error('Error en /api/saves/match-ledger:', err.message);
    if (err instanceof RangeError) {
      return res.status(413).json({ error: err.message || 'El registro combinado supera el tamaño permitido.' });
    }
    return res.status(500).json({ error: 'No se pudieron fusionar las estadísticas.' });
  } finally {
    client?.release();
  }
});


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

app.get('/api/verified', (req, res) => {
  const nicks = String(process.env.VERIFIED_NICKS || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  res.json({ ids: [], nicks });
});

// Disponibilidad de un nombre ("name") o apodo ("nick") para un jugador
app.get('/api/identity/check', async (req, res) => {
  const field = String(req.query.field || '');
  const value = String(req.query.value || '').trim();
  const id = String(req.query.id || '');
  if (!['name', 'nick'].includes(field) || !value) return res.json({ available: false });
  if (!process.env.DATABASE_URL) return res.json({ available: true });
  try {
    const claim = await pool.query(
      'SELECT player_id FROM identity_claims WHERE field = $1 AND lower(value) = lower($2) LIMIT 1',
      [field, value]
    );
    if (claim.rows.length && claim.rows[0].player_id !== id) return res.json({ available: false });
    if (field === 'nick') {
      const acc = await pool.query('SELECT 1 FROM users WHERE lower(username) = lower($1) LIMIT 1', [value]);
      if (acc.rows.length) return res.json({ available: false });
    }
    res.json({ available: true });
  } catch (err) {
    res.status(500).json({ available: false });
  }
});

// Reclama nombre y apodo usando exclusivamente la identidad vinculada a la sesión.
app.post('/api/identity/claim', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;

  const fields = {};
  for (const field of ['name', 'nick']) {
    const value = String((req.body || {})[field] || '').trim();
    if (value.length > 40) return res.status(400).json({ success: false, error: 'Nombre demasiado largo.' });
    if (value) fields[field] = value;
  }
  if (!Object.keys(fields).length) {
    return res.status(400).json({ success: false, error: 'Falta el nombre o apodo.' });
  }

  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const account = await client.query(
      'SELECT player_id FROM users WHERE id = $1 FOR UPDATE',
      [auth.id]
    );
    const playerId = String(account.rows[0]?.player_id || '').trim();
    if (!playerId || !PLAYER_ID_RE.test(playerId)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, error: 'La cuenta no tiene un ID de jugador vinculado.' });
    }

    for (const [field, value] of Object.entries(fields)) {
      const taken = await client.query(
        'SELECT 1 FROM identity_claims WHERE field = $1 AND lower(value) = lower($2) AND player_id <> $3 LIMIT 1',
        [field, value, playerId]
      );
      if (taken.rows.length) {
        await client.query('ROLLBACK');
        return res.status(409).json({ success: false, error: 'Ese nombre o apodo ya está en uso.' });
      }
    }

    await client.query('DELETE FROM identity_claims WHERE player_id = $1', [playerId]);
    for (const [field, value] of Object.entries(fields)) {
      await client.query(
        'INSERT INTO identity_claims (player_id, field, value) VALUES ($1, $2, $3)',
        [playerId, field, value]
      );
    }
    await client.query('COMMIT');
    return res.json({ success: true });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error('Error en /api/identity/claim:', err.message);
    return res.status(500).json({ success: false });
  } finally {
    if (client) client.release();
  }
});

// ========================================================
// TIENDA (monedas y artículos). Los precios viven SOLO en el servidor.
// ========================================================
const SHOP_PRICES = {
  neon: 200, gold: 350, crimson: 250, toxic: 180, void: 400, ice: 180,
  nv_scope: 350
};
const SHOP_BANNERS = new Set(['default', 'neon', 'gold', 'crimson', 'toxic', 'void', 'ice']);
const DAILY_COINS = 100;

async function shopState(userId) {
  const u = await pool.query('SELECT coins, banner_id, daily_claim FROM users WHERE id = $1', [userId]);
  if (!u.rows.length) return null;
  const owned = await pool.query('SELECT item_id FROM shop_owned WHERE user_id = $1', [userId]);
  const today = new Date().toISOString().slice(0, 10);
  const claimed = u.rows[0].daily_claim ? new Date(u.rows[0].daily_claim).toISOString().slice(0, 10) === today : false;
  return {
    coins: u.rows[0].coins ?? 350,
    banner: u.rows[0].banner_id || 'default',
    owned: owned.rows.map((r) => r.item_id),
    dailyClaimedToday: claimed
  };
}

// Estado de la tienda del jugador (monedas, artículos, banner)
app.get('/api/shop/state', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const st = await shopState(auth.id);
    if (!st) return res.status(404).json({ error: 'Cuenta no encontrada.' });
    res.json(st);
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cargar la tienda.' });
  }
});

// Compra un artículo: el precio lo decide el servidor, no el navegador
app.post('/api/shop/buy', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const itemId = String((req.body || {}).itemId || '');
  const price = SHOP_PRICES[itemId];
  if (price === undefined) return res.status(400).json({ error: 'Ese artículo no está en la tienda.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    // Serializa compras de la misma cuenta para impedir doble cobro por solicitudes simultáneas.
    const account = await client.query('SELECT coins FROM users WHERE id = $1 FOR UPDATE', [auth.id]);
    if (!account.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Cuenta no encontrada.' });
    }
    const owned = await client.query('SELECT 1 FROM shop_owned WHERE user_id = $1 AND item_id = $2', [auth.id, itemId]);
    if (owned.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ya tienes este artículo.' });
    }
    if (Number(account.rows[0].coins) < price) {
      await client.query('ROLLBACK');
      return res.status(402).json({ error: 'No tienes suficientes monedas.' });
    }
    const debit = await client.query(
      'UPDATE users SET coins = coins - $2 WHERE id = $1 RETURNING coins',
      [auth.id, price]
    );
    await client.query('INSERT INTO shop_owned (user_id, item_id) VALUES ($1, $2)', [auth.id, itemId]);
    await client.query('COMMIT');
    return res.json({ success: true, coins: debit.rows[0].coins, itemId });
  } catch (err) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) {}
    }
    return res.status(500).json({ error: 'No se pudo completar la compra.' });
  } finally {
    if (client) client.release();
  }
});

// Equipa un banner que ya es tuyo
app.post('/api/shop/equip', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const bannerId = String((req.body || {}).bannerId || 'default');
  if (!SHOP_BANNERS.has(bannerId)) return res.status(400).json({ error: 'Banner no válido.' });
  try {
    if (bannerId !== 'default') {
      const owned = await pool.query('SELECT 1 FROM shop_owned WHERE user_id = $1 AND item_id = $2', [auth.id, bannerId]);
      if (!owned.rows.length) return res.status(403).json({ error: 'No tienes ese banner.' });
    }
    await pool.query('UPDATE users SET banner_id = $2 WHERE id = $1', [auth.id, bannerId]);
    res.json({ success: true, banner: bannerId });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo equipar el banner.' });
  }
});

// Monedas diarias: una vez por día (fecha del servidor)
app.post('/api/shop/daily-claim', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const r = await pool.query(
      `UPDATE users SET coins = coins + $2, daily_claim = CURRENT_DATE
       WHERE id = $1 AND (daily_claim IS NULL OR daily_claim < CURRENT_DATE)
       RETURNING coins`,
      [auth.id, DAILY_COINS]
    );
    if (!r.rows.length) return res.status(409).json({ error: 'Ya reclamaste las monedas de hoy.' });
    res.json({ success: true, coins: r.rows[0].coins, added: DAILY_COINS });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo reclamar.' });
  }
});

// Solicitud de amistad (el usuario que envía se toma de la sesión; el destinatario es un apodo)
app.post('/api/friends/request', friendRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const to = String((req.body || {}).to || '').trim();
  if (!to) return res.status(400).json({ error: 'Falta el destinatario.' });
  if (to.length > 40) return res.status(400).json({ error: 'Destinatario no válido.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const sender = await client.query('SELECT username FROM users WHERE id = $1 LIMIT 1', [auth.id]);
    if (!sender.rows.length) {
      await client.query('ROLLBACK');
      return res.status(401).json({ error: 'La cuenta ya no está disponible.' });
    }
    const requesterName = String(sender.rows[0].username || '').trim();
    if (!requesterName) {
      await client.query('ROLLBACK');
      return res.status(401).json({ error: 'La cuenta no tiene un nombre válido.' });
    }
    const recipient = await client.query(
      'SELECT id, username FROM users WHERE lower(username) = lower($1) ORDER BY id LIMIT 2',
      [to]
    );
    if (!recipient.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'No existe ese jugador.' });
    }
    if (recipient.rows.length !== 1) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ese apodo no identifica una cuenta única.' });
    }
    const target = recipient.rows[0];
    if (Number(target.id) === Number(auth.id)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'No puedes agregarte a ti mismo.' });
    }
    // Serializa solicitudes entre el mismo par de cuentas para evitar duplicados simultáneos.
    const firstId = Math.min(Number(auth.id), Number(target.id));
    const secondId = Math.max(Number(auth.id), Number(target.id));
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [firstId, secondId]);
    const existing = await client.query(
      `SELECT status, from_name, to_name FROM friend_requests
       WHERE (from_user_id = $1 AND to_user_id = $2)
          OR (from_user_id = $2 AND to_user_id = $1)
       ORDER BY created_at DESC LIMIT 1`,
      [auth.id, target.id]
    );
    if (existing.rows.length) {
      const row = existing.rows[0];
      if (row.status === 'aceptada') {
        await client.query('COMMIT');
        return res.json({ success: true, status: 'aceptada' });
      }
      if (row.status === 'enviada') {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: row.from_name.toLowerCase() === String(requesterName).toLowerCase()
          ? 'Ya enviaste una solicitud a ese jugador.'
          : 'Ese jugador ya te envió una solicitud.' });
      }
    }
    await client.query(
      'INSERT INTO friend_requests (from_user_id, to_user_id, from_name, to_name, status) VALUES ($1, $2, $3, $4, \'enviada\')',
      [auth.id, target.id, requesterName, target.username]
    );
    await client.query('COMMIT');
    return res.json({ success: true, status: 'enviada' });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    return res.status(500).json({ error: 'No se pudo enviar la solicitud.' });
  } finally {
    if (client) client.release();
  }
});

// ========================================================
// CLANES (tabla real). Un jugador solo puede estar en un clan.
// ========================================================
const CLAN_KEYS_OK = /^[A-Za-z0-9_ -]{3,40}$/;
const CLAN_TAG_OK = /^[A-Za-z0-9]{2,6}$/;

app.get('/api/clans', async (req, res) => {
  if (!requireDB(res)) return;
  try {
    const r = await pool.query(`
      SELECT c.id, c.name, c.tag, c.level, c.max_members AS max, c.buff, c.description AS desc,
             (SELECT COUNT(*) FROM clan_members m WHERE m.clan_id = c.id)::int AS count,
             COALESCE((SELECT array_agg(u.username ORDER BY u.username) FROM clan_members m JOIN users u ON u.id = m.user_id WHERE m.clan_id = c.id), '{}') AS members
      FROM clans c ORDER BY c.created_at`);
    res.json({ clans: r.rows });
  } catch (err) {
    res.status(500).json({ error: 'No se pudieron cargar los clanes.' });
  }
});

app.post('/api/clans', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const b = req.body || {};
  const name = String(b.name || '').trim();
  const tag = String(b.tag || '').trim().toUpperCase();
  const desc = String(b.desc || '').trim().slice(0, 160);
  if (!CLAN_KEYS_OK.test(name)) return res.status(400).json({ error: 'El nombre del clan debe tener de 3 a 40 caracteres.' });
  if (!CLAN_TAG_OK.test(tag)) return res.status(400).json({ error: 'La etiqueta debe tener de 2 a 6 letras o números.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const inClan = await client.query('SELECT 1 FROM clan_members WHERE user_id = $1', [auth.id]);
    if (inClan.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ya perteneces a un clan. Sal de él primero.' });
    }
    const c = await client.query(
      'INSERT INTO clans (name, tag, leader_id, description) VALUES ($1, $2, $3, $4) RETURNING id',
      [name, tag, auth.id, desc]
    );
    await client.query('INSERT INTO clan_members (user_id, clan_id) VALUES ($1, $2)', [auth.id, c.rows[0].id]);
    await client.query('COMMIT');
    return res.status(201).json({ success: true, id: c.rows[0].id });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    return res.status(err.code === '23505' ? 409 : 500).json({ error: err.code === '23505' ? 'Ese nombre, etiqueta o membresía ya existe.' : 'No se pudo crear el clan.' });
  } finally {
    if (client) client.release();
  }
});

app.post('/api/clans/join', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const clanId = Number((req.body || {}).clanId);
  if (!Number.isSafeInteger(clanId) || clanId <= 0) return res.status(400).json({ error: 'Clan no válido.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    // Bloquear la fila del clan serializa las entradas y evita superar max_members.
    const clan = await client.query('SELECT id, max_members FROM clans WHERE id = $1 FOR UPDATE', [clanId]);
    if (!clan.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'El clan no existe.' });
    }
    const inClan = await client.query('SELECT 1 FROM clan_members WHERE user_id = $1', [auth.id]);
    if (inClan.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ya perteneces a un clan.' });
    }
    const count = await client.query('SELECT COUNT(*)::int AS total FROM clan_members WHERE clan_id = $1', [clanId]);
    if (count.rows[0].total >= clan.rows[0].max_members) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'El clan está lleno.' });
    }
    await client.query('INSERT INTO clan_members (user_id, clan_id) VALUES ($1, $2)', [auth.id, clanId]);
    await client.query('COMMIT');
    return res.json({ success: true, clanId });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    return res.status(err.code === '23505' ? 409 : 500).json({ error: err.code === '23505' ? 'Ya perteneces a un clan.' : 'No se pudo unir al clan.' });
  } finally {
    if (client) client.release();
  }
});

app.post('/api/clans/leave', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const r = await client.query('DELETE FROM clan_members WHERE user_id = $1 RETURNING clan_id', [auth.id]);
    if (!r.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'No perteneces a ningún clan.' });
    }
    // La limpieza ocurre dentro de la misma transacción que la salida.
    await client.query(
      'DELETE FROM clans c WHERE c.id = $1 AND NOT EXISTS (SELECT 1 FROM clan_members m WHERE m.clan_id = c.id)',
      [r.rows[0].clan_id]
    );
    await client.query('COMMIT');
    return res.json({ success: true });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    return res.status(500).json({ error: 'No se pudo salir del clan.' });
  } finally {
    if (client) client.release();
  }
});

app.get('/api/clans/mine', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const r = await pool.query('SELECT c.id, c.name, c.tag, c.level, c.buff, c.description AS desc FROM clan_members m JOIN clans c ON c.id = m.clan_id WHERE m.user_id = $1', [auth.id]);
    res.json({ clan: r.rows[0] || null });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cargar tu clan.' });
  }
});

// ========================================================
// AMIGOS: listar y responder solicitudes
// ========================================================
app.get('/api/friends', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const r = await pool.query(
      `SELECT COALESCE(sender.username, fr.from_name) AS from_name,
              COALESCE(recipient.username, fr.to_name) AS to_name,
              COALESCE(sender.player_id, '') AS from_id,
              COALESCE(recipient.player_id, '') AS to_id,
              fr.status
       FROM friend_requests fr
       LEFT JOIN users sender ON sender.id = fr.from_user_id
       LEFT JOIN users recipient ON recipient.id = fr.to_user_id
       WHERE fr.from_user_id = $1 OR fr.to_user_id = $1
       ORDER BY fr.created_at DESC LIMIT 200`, [auth.id]);
    res.json({ friends: r.rows });
  } catch (err) {
    res.status(500).json({ error: 'No se pudieron cargar los amigos.' });
  }
});

// Eliminar una amistad o solicitud: siempre se resuelve por IDs de cuenta, nunca por nombre ambiguo.
app.post('/api/friends/remove', friendRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const name = String((req.body || {}).name || '').trim();
  if (!name || name.length > 40) return res.status(400).json({ error: 'Jugador no válido.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const target = await client.query(
      'SELECT id FROM users WHERE lower(username) = lower($1) ORDER BY id LIMIT 2',
      [name]
    );
    if (target.rows.length !== 1) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'No se encontró una cuenta única para ese jugador.' });
    }
    const targetId = Number(target.rows[0].id);
    if (!Number.isSafeInteger(targetId) || targetId <= 0 || targetId === Number(auth.id)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'No puedes eliminar esa relación.' });
    }
    const removed = await removeFriendRelation(client, auth.id, targetId);
    await client.query('COMMIT');
    res.json({ success: true, removed: removed.rowCount || 0 });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    res.status(500).json({ error: 'No se pudo eliminar la amistad.' });
  } finally {
    if (client) client.release();
  }
});

app.post('/api/friends/respond', friendRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const from = String((req.body || {}).from || '');
  const accept = !!(req.body || {}).accept;
  try {
    const sender = await pool.query(
      'SELECT id FROM users WHERE lower(username) = lower($1) ORDER BY id LIMIT 2',
      [from]
    );
    if (sender.rows.length !== 1) {
      return res.status(404).json({ error: 'No hay una cuenta única para esa solicitud.' });
    }
    const r = await pool.query(
      `UPDATE friend_requests SET status = $3
       WHERE from_user_id = $1 AND to_user_id = $2 AND status = 'enviada' RETURNING id`,
      [sender.rows[0].id, auth.id, accept ? 'aceptada' : 'rechazada']);
    if (!r.rows.length) return res.status(404).json({ error: 'No hay solicitud pendiente de ese jugador.' });
    res.json({ success: true, status: accept ? 'aceptada' : 'rechazada' });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo responder.' });
  }
});

// ========================================================
// CORREO: 💰 Bolsa de Oro por correos (solo cuentas verificadas)
// ========================================================
app.get('/api/mail', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const u = await pool.query('SELECT gold, verified FROM users WHERE id = $1', [auth.id]);
    if (!u.rows.length) return res.status(404).json({ error: 'Cuenta no encontrada.' });
    const m = await pool.query(
      'SELECT id, subject, gold, claimed FROM mails WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50',
      [auth.id]
    );
    res.json({ gold: u.rows[0].gold | 0, verified: !!u.rows[0].verified, mails: m.rows });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cargar el correo.' });
  }
});

app.post('/api/mail/claim', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const id = Number((req.body || {}).id);
  if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Correo no válido.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    // Reclamo y abono forman una sola operación: nunca marcar como cobrado sin entregar el oro.
    const m = await client.query(
      'UPDATE mails SET claimed = true WHERE id = $1 AND user_id = $2 AND claimed = false RETURNING gold',
      [id, auth.id]
    );
    if (!m.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ese correo ya fue reclamado o no existe.' });
    }
    const added = Number(m.rows[0].gold) || 0;
    const u = await client.query('UPDATE users SET gold = gold + $1 WHERE id = $2 RETURNING gold', [added, auth.id]);
    if (!u.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Cuenta no encontrada.' });
    }
    await client.query('COMMIT');
    return res.json({ success: true, added, gold: u.rows[0].gold });
  } catch (err) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) {}
    }
    return res.status(500).json({ error: 'No se pudo reclamar.' });
  } finally {
    if (client) client.release();
  }
});

// ========================================================
// DATOS DEL JUGADOR (logros y progreso del navegador, solo claves permitidas)
// ========================================================
const USER_DATA_KEYS = new Set(['cloneXit.achv95.v1', 'cloneXit.friends.v1', 'cloneXit.skills.v1', 'cloneXit.profileExtra.v1', 'cloneXit.stash.v1']);

app.get('/api/data/:key', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const key = String(req.params.key || '');
  if (!USER_DATA_KEYS.has(key)) return res.status(400).json({ error: 'Clave no permitida.' });
  try {
    const r = await pool.query('SELECT value, updated_at FROM user_data WHERE user_id = $1 AND data_key = $2', [auth.id, key]);
    res.json({ value: r.rows[0] ? r.rows[0].value : null, updatedAt: r.rows[0] ? r.rows[0].updated_at : null });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cargar.' });
  }
});

app.put('/api/data/:key', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const key = String(req.params.key || '');
  if (!USER_DATA_KEYS.has(key)) return res.status(400).json({ error: 'Clave no permitida.' });
  const value = (req.body || {}).value;
  if (value === undefined) return res.status(400).json({ error: 'Falta el valor.' });
  if (JSON.stringify(value).length > 200000) return res.status(413).json({ error: 'Datos demasiado grandes.' });
  try {
    await pool.query(
      `INSERT INTO user_data (user_id, data_key, value, updated_at) VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
       ON CONFLICT (user_id, data_key) DO UPDATE SET value = EXCLUDED.value, updated_at = CURRENT_TIMESTAMP`,
      [auth.id, key, JSON.stringify(value)]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo guardar.' });
  }
});

app.get('/api/health', (req, res) => {
  const ready = dbReady && !!process.env.DATABASE_URL;
  res.status(ready ? 200 : 503).json({
    status: ready ? 'online' : 'degraded',
    database: ready ? 'ready' : 'unavailable',
    reason: ready ? null : (dbInitError || 'db_not_configured'),
    game: 'Dead Horizon Multiplayer Server',
    time: new Date()
  });
});

// ========================================================
// 5. MULTIJUGADOR POR SALAS (WEBSOCKETS)
//    Cada jugador entra a una sala-mundo. Movimiento, disparos y chat
//    solo llegan a los jugadores de esa sala.
// ========================================================
const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });
const clients = new Map();   // ws -> { id, username, room }
const rooms = new Map();     // code -> { code, host, members: Set<ws>, spectators: Set<ws>, watchers: Set<ws>, started, createdAt }
const MAX_SPECTATORS = 10;
const MAX_ROOM = 8;
const RECONNECT_GRACE_MS = 45_000;
const globalHistory = []; // últimos 50 mensajes del chat global

function roomCode() {
  const chars = PLAYER_ID_ALPHABET;
  let c;
  do {
    c = 'CX-' + Array.from(crypto.randomBytes(4), (x) => chars[x % chars.length]).join('');
  } while (rooms.has(c));
  return c;
}

function sendTo(ws, data) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
}

function roomMembers(room, exclude = null) {
  return Array.from(room.members).filter((w) => w !== exclude).map((w) => clients.get(w)).filter(Boolean);
}

function broadcastRoom(room, data, exclude = null) {
  const payload = JSON.stringify(data);
  for (const w of room.members) {
    if (w !== exclude && w.readyState === WebSocket.OPEN) w.send(payload);
  }
}

function broadcastRoomUpdate(room) {
  const members = roomMembers(room);
  const names = members.map((p) => p.username);
  const hostMe = members.find((p) => p.id === room.host && !p.disconnectedAt);
  broadcastRoom(room, {
    type: 'room_update', code: room.code,
    host: hostMe ? hostMe.username : '',
    hostId: hostMe ? hostMe.id : null,
    players: names,
    state: buildRoomSnapshot(room, clients)
  });
}

function leaveRoom(ws) {
  const me = clients.get(ws);
  if (!me || !me.room) return;
  const room = rooms.get(me.room);
  me.room = null;
  if (!room) return;
  room.members.delete(ws);
  room.spectators.delete(ws);
  room.watchers.delete(ws);
  if (room.members.size === 0) {
    for (const w of Array.from(room.spectators)) {
      const c = clients.get(w);
      if (c) c.spectating = null;
      sendTo(w, { type: 'spectate_ended', reason: 'room_closed' });
    }
    room.spectators.clear();
    rooms.delete(room.code);
  } else {
    room.revision = (Number(room.revision) || 0) + 1;
    updateZombieStream(room);
    room.host = electRoomHost(room, clients, room.host);
    broadcastRoom(room, { type: 'player_left', id: me.id });
    sendSpectators(room, { type: 'player_left', id: me.id });
    broadcastRoomUpdate(room);
  }
}

function roomPlayers(room) {
  return roomMembers(room).map((p) => ({
    id: p.id, username: p.username,
    x: Number.isFinite(p.x) ? p.x : 0,
    y: Number.isFinite(p.y) ? p.y : 0,
    z: Number.isFinite(p.z) ? p.z : 16,
    yaw: Number.isFinite(p.yaw) ? p.yaw : 0,
    action: 'idle',
    health: typeof p.health === 'number' ? p.health : 100,
    connected: !p.disconnectedAt
  }));
}

// ---------- modo espectador ----------
// spectators: cuentas que ven la partida desde fuera (no cuentan como jugadores).
// watchers: quienes necesitan ver los infectados del otro jugador (espectadores y jugadores caídos).
function sendSpectators(room, data) {
  if (!room || !room.spectators || room.spectators.size === 0) return;
  const payload = JSON.stringify(data);
  for (const w of room.spectators) if (w.readyState === WebSocket.OPEN) w.send(payload);
}

function updateZombieStream(room) {
  const on = room.watchers.size > 0;
  if (room._stream === on) return;
  room._stream = on;
  broadcastRoom(room, { type: 'spec_stream', on });
}

function stopSpectating(ws, reason = 'stop', notify = true) {
  const me = clients.get(ws);
  if (!me || !me.spectating) return;
  const room = rooms.get(me.spectating);
  me.spectating = null;
  if (room) {
    room.spectators.delete(ws);
    room.watchers.delete(ws);
    updateZombieStream(room);
  }
  if (notify) sendTo(ws, { type: 'spectate_ended', reason });
}

function joinRoom(ws, room) {
  const me = clients.get(ws);
  if (!me || !room || rooms.get(room.code) !== room) return false;
  // Repetir la entrada a la misma sala no debe borrar la sala si el jugador era el último miembro.
  if (me.room === room.code && room.members.has(ws)) {
    const players = roomPlayers(room);
    const hostMe = roomMembers(room).find((p) => p.id === room.host);
    const snapshot = buildRoomSnapshot(room, clients);
    sendTo(ws, { type: 'room_joined', code: room.code, host: hostMe ? hostMe.username : me.username, hostId: room.host, players: players.map((p) => p.username), selfId: me.id, state: snapshot });
    sendTo(ws, { type: 'init', selfId: me.id, players: players.filter((p) => p.id !== me.id), room: snapshot });
    return true;
  }
  leaveRoom(ws);
  // Si la salida anterior cerró esta misma sala, nunca insertar en una referencia huérfana.
  if (rooms.get(room.code) !== room) return false;
  room.members.add(ws);
  me.room = room.code;
  me.roomJoinedAt = Date.now();
  me.disconnectedAt = null;
  if (!Number.isSafeInteger(room.revision)) room.revision = 0;
  room.revision += 1;
  const players = roomPlayers(room);
  const hostMe = roomMembers(room).find((p) => p.id === room.host);
  const snapshot = buildRoomSnapshot(room, clients);
  sendTo(ws, { type: 'room_joined', code: room.code, host: hostMe ? hostMe.username : me.username, hostId: room.host, players: players.map((p) => p.username), selfId: me.id, state: snapshot });
  sendTo(ws, { type: 'init', selfId: me.id, players: players.filter((p) => p.id !== me.id), room: snapshot });
  const joinedPayload = { type: 'player_joined', player: {
    id: me.id, username: me.username,
    x: Number.isFinite(me.x) ? me.x : 0,
    y: Number.isFinite(me.y) ? me.y : 0,
    z: Number.isFinite(me.z) ? me.z : 16,
    yaw: Number.isFinite(me.yaw) ? me.yaw : 0,
    action: 'idle',
    health: Number.isFinite(me.health) ? Math.max(0, Math.min(100, me.health)) : 100,
    seq: Number.isSafeInteger(me.stateSeq) ? me.stateSeq : 0,
    connected: true
  } };
  broadcastRoom(room, joinedPayload, ws);
  sendSpectators(room, joinedPayload);
  if (room.watchers.size > 0) sendTo(ws, { type: 'spec_stream', on: true });
  broadcastRoomUpdate(room);
  return true;
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  const id = 'p_' + crypto.randomBytes(4).toString('hex');
  clients.set(ws, { id, username: 'Superviviente', room: null, friends: new Set(), x: 0, y: 0, z: 16, yaw: 0 });
  sendTo(ws, { type: 'init', selfId: id, players: [] });

  ws.on('message', async (message) => {
    let msg;
    try { msg = JSON.parse(message); } catch (e) { return; }
    const me = clients.get(ws);
    if (!me) return;
    if (!me.joined && msg.type !== 'join' && msg.type !== 'ping') return;

    if (msg.type === 'join') {
      // Una conexión solo puede fijar su identidad una vez.
      if (me.joined) return;
      const suppliedToken = String(msg.token || '').trim();
      if (suppliedToken) {
        try {
          if (!dbReady) throw new Error('Database unavailable');
          const identity = await resolveSocketIdentity(suppliedToken, {
            verify: (token) => jwt.verify(token, JWT_SECRET),
            findUser: async (accountId) => {
              const result = await pool.query(
                'SELECT id, username FROM users WHERE id = $1 LIMIT 1',
                [accountId]
              );
              return result.rows[0] || null;
            }
          });
          if (clients.get(ws) !== me || ws.readyState !== WebSocket.OPEN) return;
          me.accountId = identity.accountId;
          me.username = identity.username;
          me.authenticated = true;
        } catch (e) {
          sendTo(ws, { type: 'auth_error', error: 'Sesión no válida. Vuelve a iniciar sesión.' });
          ws.close(4001, 'Invalid authentication');
          return;
        }
      } else {
        // Los invitados no pueden elegir el nombre de una cuenta existente.
        me.username = 'Invitado_' + me.id.slice(-6);
        me.authenticated = false;
      }
      me.joined = true;
      me.avatar = String(msg.avatar || me.avatar || '').slice(0, 16);
      const resumed = me.authenticated
        ? rebindDisconnectedSession({ socket: ws, client: me, clients, rooms, now: Date.now() })
        : null;
      sendTo(ws, { type: 'global_history', messages: globalHistory });
      if (resumed && resumed.room) {
        const room = resumed.room;
        const snapshot = buildRoomSnapshot(room, clients);
        const players = roomPlayers(room);
        const hostMe = roomMembers(room).find((p) => p.id === room.host && !p.disconnectedAt);
        sendTo(ws, { type: 'room_joined', code: room.code, host: hostMe ? hostMe.username : '', hostId: room.host, players: players.map((p) => p.username), selfId: me.id, resumed: true, state: snapshot });
        sendTo(ws, { type: 'init', selfId: me.id, players: players.filter((p) => p.id !== me.id), room: snapshot });
        broadcastRoom(room, { type: 'player_reconnected', id: me.id, username: me.username, state: snapshot }, ws);
        broadcastRoomUpdate(room);
      }
      return;
    }

    // ---------- chat global ----------
    if (msg.type === 'global_chat') {
      const text = String(msg.text || '').trim().slice(0, 200);
      if (!text) return;
      const entry = { username: me.username, avatar: me.avatar, text, ts: Date.now() };
      globalHistory.push(entry);
      if (globalHistory.length > 50) globalHistory.shift();
      const payload = JSON.stringify({ type: 'global_chat', ...entry });
      for (const w of clients.keys()) {
        if (w.readyState === WebSocket.OPEN) w.send(payload);
      }
      return;
    }

    // ---------- mensajes privados (guardados; notifican si está conectado) ----------
    if (msg.type === 'dm') {
      if (!me.authenticated || !Number.isSafeInteger(Number(me.accountId))) {
        return sendTo(ws, { type: 'dm_error', error: 'Inicia sesión para enviar mensajes privados.' });
      }
      const to = String(msg.to || '').trim().slice(0, 40);
      const text = String(msg.text || '').trim().slice(0, 300);
      if (!to || !text) return;
      let recipient;
      try {
        const lookup = await pool.query(
          'SELECT id, username FROM users WHERE lower(username) = lower($1) LIMIT 2',
          [to]
        );
        if (lookup.rows.length !== 1) {
          return sendTo(ws, { type: 'dm_error', error: lookup.rows.length ? 'El nombre del destinatario no es único.' : 'No existe ese jugador.' });
        }
        recipient = lookup.rows[0];
        if (Number(recipient.id) === Number(me.accountId)) {
          return sendTo(ws, { type: 'dm_error', error: 'No puedes escribirte a ti mismo.' });
        }
        await pool.query(
          'INSERT INTO direct_messages (from_user_id, to_user_id, from_name, to_name, text) VALUES ($1, $2, $3, $4, $5)',
          [me.accountId, recipient.id, me.username, recipient.username, text]
        );
      } catch (err) {
        return sendTo(ws, { type: 'dm_error', error: 'No se pudo guardar el mensaje.' });
      }
      const entry = { type: 'dm', from: me.username, avatar: me.avatar, to: recipient.username, text, ts: Date.now() };
      let delivered = false;
      for (const [w, c] of clients) {
        if (Number(c.accountId) === Number(recipient.id) && c.authenticated && w.readyState === WebSocket.OPEN) {
          w.send(JSON.stringify(entry));
          delivered = true;
        }
      }
      sendTo(ws, { ...entry, delivered });
      return;
    }

    if (msg.type === 'dm_history') {
      const other = String(msg.with || '').trim().slice(0, 40);
      if (!me.authenticated || !other || !process.env.DATABASE_URL) {
        return sendTo(ws, { type: 'dm_history', with: other, messages: [] });
      }
      try {
        const lookup = await pool.query(
          'SELECT id, username FROM users WHERE lower(username) = lower($1) LIMIT 2',
          [other]
        );
        if (lookup.rows.length !== 1) {
          return sendTo(ws, { type: 'dm_error', error: 'No se encontró una cuenta única para esa conversación.' });
        }
        const otherId = Number(lookup.rows[0].id);
        const r = await pool.query(
          `SELECT from_name, to_name, text, created_at FROM direct_messages
           WHERE (from_user_id = $1 AND to_user_id = $2)
              OR (from_user_id = $2 AND to_user_id = $1)
           ORDER BY created_at DESC LIMIT 50`,
          [me.accountId, otherId]
        );
        sendTo(ws, { type: 'dm_history', with: other, messages: r.rows.reverse().map((x) => ({
          from: x.from_name, to: x.to_name, text: x.text, ts: new Date(x.created_at).getTime()
        })) });
      } catch (err) {
        sendTo(ws, { type: 'dm_error', error: 'No se pudo cargar la conversación.' });
      }
      return;
    }

    if (msg.type === 'room_list') {
      const list = Array.from(rooms.values())
        .filter((r) => r.members.size > 0)
        .map((r) => ({ code: r.code, count: r.members.size, names: roomMembers(r).map((p) => p.username).slice(0, 8) }));
      sendTo(ws, { type: 'room_list', rooms: list });
      return;
    }

    if (msg.type === 'room_create') {
      const room = { code: roomCode(), host: me.id, members: new Set(), spectators: new Set(), watchers: new Set(), started: false, revision: 1, zombies: [], zombieSeq: 0, zombieUpdatedAt: 0, createdAt: Date.now() };
      rooms.set(room.code, room);
      joinRoom(ws, room);
      return;
    }

    if (msg.type === 'room_join') {
      const code = String(msg.code || '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) return sendTo(ws, { type: 'room_error', error: 'Esa sala no existe o ya se cerró.' });
      const admission = checkRoomAdmission(
        Array.from(room.members, (memberWs) => [memberWs, clients.get(memberWs)]),
        { socket: ws, accountId: me.accountId, authenticated: me.authenticated },
        MAX_ROOM
      );
      if (admission.reason === 'duplicate_account') {
        return sendTo(ws, { type: 'room_error', error: 'Esta cuenta ya tiene una sesión dentro de esa sala.' });
      }
      if (admission.reason === 'full') return sendTo(ws, { type: 'room_error', error: 'La sala está llena.' });
      if (!joinRoom(ws, room)) return sendTo(ws, { type: 'room_error', error: 'La sala cambió mientras intentabas entrar. Actualiza la lista.' });
      return;
    }

    if (msg.type === 'room_leave') {
      leaveRoom(ws);
      sendTo(ws, { type: 'room_left' });
      return;
    }

    // ---------- ver la partida de un amigo en vivo ----------
    // Lista de amigos del jugador (solo nombres): sirve para decidir quién puede verle la partida
    if (msg.type === 'set_friends') {
      const names = Array.isArray(msg.names) ? msg.names : [];
      me.friends = new Set(names.slice(0, 300).map((n) => String(n || '').trim().toLowerCase()).filter(Boolean));
      return;
    }

    if (msg.type === 'spectate_friend') {
      const wanted = String(msg.target || '').trim().toLowerCase();
      if (!wanted) return;
      if (!me.authenticated || !Number.isSafeInteger(Number(me.accountId))) {
        return sendTo(ws, { type: 'spectate_error', error: 'Inicia sesión para usar el modo espectador.' });
      }
      if (wanted === me.username.toLowerCase()) return sendTo(ws, { type: 'spectate_error', error: 'No puedes verte a ti mismo.' });
      const matches = [];
      for (const [w, c] of clients) {
        if (w !== ws && c.username.toLowerCase() === wanted && c.room && c.authenticated) matches.push([w, c]);
      }
      if (matches.length !== 1) {
        return sendTo(ws, { type: 'spectate_error', error: matches.length ? 'Hay varias cuentas con ese nombre; no se puede identificar al jugador.' : 'Ese jugador no está en una partida ahora.' });
      }
      const [targetWs, target] = matches[0];
      const troom = rooms.get(target.room);
      if (!troom) return sendTo(ws, { type: 'spectate_error', error: 'Ese jugador no está en una partida ahora.' });
      // La autorización se consulta en la base de datos; no se confía en la lista enviada por el navegador.
      try {
        const friendship = await pool.query(
          `SELECT 1 FROM friend_requests
           WHERE status = 'aceptada'
             AND ((from_user_id = $1 AND to_user_id = $2)
               OR (from_user_id = $2 AND to_user_id = $1))
           LIMIT 1`,
          [target.accountId, me.accountId]
        );
        if (!friendship.rows.length) {
          return sendTo(ws, { type: 'spectate_error', error: 'Solo puedes ver partidas de jugadores que sean tus amigos.' });
        }
        // Revalidar ambos sockets después del await para no adjuntar conexiones cerradas o movidas.
        if (clients.get(ws) !== me || ws.readyState !== WebSocket.OPEN ||
            clients.get(targetWs) !== target || target.room !== troom.code ||
            rooms.get(troom.code) !== troom) return;
      } catch (err) {
        return sendTo(ws, { type: 'spectate_error', error: 'No se pudo verificar la amistad.' });
      }
      if (!troom.started) return sendTo(ws, { type: 'spectate_error', error: 'Su partida todavía no empezó.' });
      if (troom.spectators.size >= MAX_SPECTATORS) return sendTo(ws, { type: 'spectate_error', error: 'Ya hay demasiados espectadores en esa partida.' });
      stopSpectating(ws, 'switch', false);
      leaveRoom(ws);
      troom.spectators.add(ws);
      troom.watchers.add(ws);
      me.spectating = troom.code;
      sendTo(ws, { type: 'spectate_started', code: troom.code, target: target.username, targetId: target.id, players: roomPlayers(troom) });
      sendTo(targetWs, { type: 'spectated_by', username: me.username });
      updateZombieStream(troom);
      return;
    }

    if (msg.type === 'spectate_stop') {
      stopSpectating(ws, 'stop');
      return;
    }

    const room = me.room ? rooms.get(me.room) : null;
    if (!room) return; // sin sala no hay sincronización

    // Solo el anfitrión puede publicar el estado autoritativo de infectados.
    // El servidor valida y conserva la última instantánea para entradas y reconexiones.
    if (msg.type === 'zombie_state') {
      const accepted = acceptHostZombieSnapshot(room, me.id, msg.z, Date.now());
      if (!accepted) return;
      broadcastRoom(room, {
        type: 'zombie_state', hostId: me.id, seq: accepted.seq, z: accepted.zombies
      }, ws);
      return;
    }

    // Un jugador caído pide ver los infectados del compañero al que observa
    if (msg.type === 'spec_watch') {
      if (msg.on) room.watchers.add(ws); else room.watchers.delete(ws);
      updateZombieStream(room);
      return;
    }

    // Instantánea de infectados cercanos (solo se reenvía a quien la pidió)
    if (msg.type === 'spec_zombies') {
      if (!room.watchers.size || !Array.isArray(msg.z)) return;
      const payload = JSON.stringify({ type: 'spec_zombies', id: me.id, z: msg.z.slice(0, 40) });
      for (const w of room.watchers) if (w !== ws && w.readyState === WebSocket.OPEN) w.send(payload);
      return;
    }

    // Iniciar partida: avisa a todos los de la sala (aunque sea un solo jugador)
    if (msg.type === 'room_start') {
      if (room.host !== me.id || me.disconnectedAt) {
        return sendTo(ws, { type: 'room_error', error: 'Solo el anfitrión actual puede iniciar la partida.' });
      }
      room.started = true;
      room.revision = (Number(room.revision) || 0) + 1;
      const state = buildRoomSnapshot(room, clients);
      broadcastRoom(room, { type: 'room_started', code: room.code, by: me.username, members: roomMembers(room).map((p) => p.username), state });
      return;
    }

    if (msg.type === 'move') {
      const coords = [msg.x, msg.y, msg.z, msg.yaw];
      if (!coords.every((v) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 100000)) return;
      me.x = msg.x; me.y = msg.y; me.z = msg.z; me.yaw = msg.yaw;
      me.stateSeq = Number.isSafeInteger(me.stateSeq) ? me.stateSeq + 1 : 1;
      if (typeof msg.health === 'number' && Number.isFinite(msg.health)) me.health = Math.max(0, Math.min(100, msg.health));
      const action = typeof msg.action === 'string' ? msg.action.slice(0, 24) : 'idle';
      const movedPayload = { type: 'player_moved', id: me.id, seq: me.stateSeq, x: me.x, y: me.y, z: me.z, yaw: me.yaw, action, health: me.health };
      broadcastRoom(room, movedPayload, ws);
      sendSpectators(room, movedPayload);
      return;
    }

    if (msg.type === 'shoot') {
      const validVector = (v) => v && typeof v === 'object' &&
        ['x', 'y', 'z'].every((k) => typeof v[k] === 'number' && Number.isFinite(v[k]) && Math.abs(v[k]) <= 100000);
      if (!validVector(msg.origin) || !validVector(msg.direction)) return;
      broadcastRoom(room, {
        type: 'player_shoot', id: me.id, origin: msg.origin,
        direction: msg.direction, weapon: String(msg.weapon || '').slice(0, 40)
      }, ws);
      return;
    }

    // Clanes: chat y aviso de guerra llegan a todos los jugadores conectados
    if (msg.type === 'clan_chat') {
      // solo llega a los miembros del mismo clan (según la base de datos)
      let allowed = new Set();
      try {
        if (process.env.DATABASE_URL && me.accountId) {
          const r = await pool.query(
            `SELECT u.username FROM clan_members m
             JOIN clan_members m2 ON m2.clan_id = m.clan_id
             JOIN users u ON u.id = m2.user_id
             WHERE m.user_id = $1`, [me.accountId]);
          allowed = new Set(r.rows.map((x) => String(x.username).toLowerCase()));
        }
      } catch (e) { /* sin clan */ }
      if (!allowed.size) return;
      const out = JSON.stringify({ ...msg, from: me.username, user: me.username });
      for (const [w, c] of clients) {
        if (w !== ws && w.readyState === WebSocket.OPEN && allowed.has(String(c.username).toLowerCase())) w.send(out);
      }
      return;
    }
    if (msg.type === 'clan_war_start') {
      const out = JSON.stringify({ ...msg, user: me.username });
      for (const w of clients.keys()) if (w !== ws && w.readyState === WebSocket.OPEN) w.send(out);
      return;
    }
    // Logros públicos: se reenvían a la sala
    if (msg.type === 'achievements') {
      const vr = me.room ? rooms.get(me.room) : null;
      if (vr) broadcastRoom(vr, { type: 'achievements', from: me.username, payload: msg.payload }, ws);
      return;
    }

    // Invitaciones de dúo: el servidor valida amistad y presencia en la misma sala.
    if (msg.type === 'duo_invite') {
      const room = me.room ? rooms.get(me.room) : null;
      if (!me.authenticated || !room || !dbReady) {
        sendTo(ws, { type: 'duo_invite_error', error: 'Debes estar conectado a una sala con tu cuenta para invitar.' });
        return;
      }
      const recipient = findUniqueSocketRecipient(
        Array.from(room.members, (memberWs) => [memberWs, clients.get(memberWs)]),
        { sender: ws, targetUsername: String(msg.to || ''), openState: WebSocket.OPEN }
      );
      if (!recipient) {
        sendTo(ws, { type: 'duo_invite_error', error: 'Ese amigo no está conectado en esta sala.' });
        return;
      }
      const [targetWs, target] = recipient;
      if (!target.authenticated || !Number.isSafeInteger(Number(target.accountId))) {
        sendTo(ws, { type: 'duo_invite_error', error: 'El amigo debe entrar con su cuenta.' });
        return;
      }
      try {
        const friendship = await pool.query(
          `SELECT id FROM friend_requests
           WHERE status = 'aceptada'
             AND ((from_user_id = $1 AND to_user_id = $2)
               OR (from_user_id = $2 AND to_user_id = $1))
           LIMIT 1`,
          [me.accountId, target.accountId]
        );
        if (!friendship.rows.length) {
          sendTo(ws, { type: 'duo_invite_error', error: 'Solo puedes invitar a amigos que hayan aceptado tu solicitud.' });
          return;
        }
        if (clients.get(ws) !== me || clients.get(targetWs) !== target ||
            ws.readyState !== WebSocket.OPEN || targetWs.readyState !== WebSocket.OPEN ||
            me.room !== target.room) return;
        sendTo(targetWs, {
          type: 'duo_invite',
          from: me.username,
          to: target.username,
          accepted: !!msg.accepted
        });
      } catch (_) {
        sendTo(ws, { type: 'duo_invite_error', error: 'No se pudo validar la amistad. Inténtalo de nuevo.' });
      }
      return;
    }

    // Chat de voz (WebRTC): solo se reenvía la señalización entre jugadores de la MISMA sala
    if (msg.type === 'rtc_signal') {
      const vroom = me.room ? rooms.get(me.room) : null;
      if (!vroom) return;
      if (JSON.stringify(msg.data || {}).length > 8000) return;
      const recipient = findUniqueSocketRecipient(
        Array.from(vroom.members, (w) => [w, clients.get(w)]),
        {
          sender: ws,
          targetId: String(msg.toId || ''),
          targetUsername: String(msg.to || ''),
          openState: WebSocket.OPEN
        }
      );
      if (!recipient) return;
      const [targetWs] = recipient;
      sendTo(targetWs, { type: 'rtc_signal', from: me.username, fromId: me.id, data: msg.data });
      return;
    }

    // Regalos de inventario: solo el destinatario de esta misma sala los recibe.
    if (msg.type === 'ammo_gift' || msg.type === 'heal_gift') {
      const targetId = typeof msg.targetId === 'string' ? msg.targetId.slice(0, 80) : '';
      const targetWs = Array.from(room.members).find((memberWs) => {
        const member = clients.get(memberWs);
        return member && member.id === targetId && !member.disconnectedAt;
      });
      if (!targetWs || targetWs === ws) return;
      if (msg.type === 'ammo_gift') {
        const ammoType = ['ammo_pistol', 'ammo_rifle'].includes(msg.ammoType) ? msg.ammoType : null;
        const qty = Number(msg.qty);
        const allowedQty = ammoType === 'ammo_pistol' ? 8 : ammoType === 'ammo_rifle' ? 15 : 0;
        if (!ammoType || qty !== allowedQty) return;
        sendTo(targetWs, { type: 'ammo_gift', id: me.id, from: me.username, ammoType, qty });
      } else {
        const hp = Number(msg.hp);
        if (hp !== 30 && hp !== 65) return;
        sendTo(targetWs, { type: 'heal_gift', id: me.id, from: me.username, hp });
      }
      return;
    }

    // Avisos visuales y tácticos: se reenvían al resto de la sala.
    if (['beacon_flare','radar_ping','tactical_ping','team_emote','vehicle_horn','zombie_eliminated'].includes(msg.type)) {
      broadcastRoom(room, { ...msg, id: me.id, username: me.username }, ws);
      return;
    }

    // Revivir compañeros caídos
    if (msg.type === 'set_profile') {
      me.avatar = String(msg.avatar || '').slice(0, 16);
      return;
    }
    if (msg.type === 'revive_downed' || msg.type === 'revive_up') {
      broadcastRoom(room, { type: msg.type, id: me.id, username: me.username, x: Number(msg.x) || 0, z: Number(msg.z) || 0 }, ws);
      return;
    }
    if (msg.type === 'revive_do') {
      const target = roomMembers(room).find((p) => p.username === String(msg.target || ''));
      if (!target) return;
      for (const w of room.members) {
        if (clients.get(w) === target) sendTo(w, { type: 'revive_do', by: me.username });
      }
      broadcastRoom(room, { type: 'revive_up', id: target.id, username: target.username }, ws);
      return;
    }

    if (msg.type === 'chat') {
      const text = String(msg.text || '').trim().slice(0, 120);
      if (!text) return;
      broadcastRoom(room, { type: 'chat_msg', id: me.id, username: me.username, avatar: me.avatar, text });
      return;
    }
  });

  ws.on('close', () => {
    const disconnected = clients.get(ws);
    stopSpectating(ws, 'close', false);
    if (disconnected && disconnected.authenticated && disconnected.room) {
      const room = rooms.get(disconnected.room);
      if (room && room.members.has(ws)) {
        disconnected.disconnectedAt = Date.now();
        room.watchers.delete(ws);
        disconnected.reconnectTimer = setTimeout(() => {
          if (clients.get(ws) !== disconnected || !disconnected.disconnectedAt) return;
          leaveRoom(ws);
          clients.delete(ws);
        }, RECONNECT_GRACE_MS);
        disconnected.reconnectTimer.unref?.();
        room.host = electRoomHost(room, clients, room.host);
        room.revision = (Number(room.revision) || 0) + 1;
        broadcastRoom(room, { type: 'player_disconnected', id: disconnected.id, username: disconnected.username, reconnectWindowMs: RECONNECT_GRACE_MS });
        broadcastRoomUpdate(room);
        return;
      }
    }
    leaveRoom(ws);
    clients.delete(ws);
  });
});

server.listen(port, () => {
  console.log(`Servidor Multijugador y API Dead Horizon activo en puerto ${port}`);
});

          THEN (EXCLUDED.save_data #>> '{stats,kills}')::numeric ELSE 0 END,
        CASE WHEN COALESCE(EXCLUDED.save_data->>'playTime', '') ~ '^[0-9]+
      RETURNING user_id
    `, [auth.id, slot, serialized, incomingUpdatedAt]);
    if (r.rowCount === 0) {
      const exists = await pool.query('SELECT 1 FROM users WHERE id = $1', [auth.id]);
      if (!exists.rows.length) return res.status(404).json({ error: 'La cuenta ya no existe.' });
      return res.status(409).json({ error: 'Existe una partida más reciente en la nube. Se conservaron esos datos.' });
    }
    res.json({ success: true, message: 'Partida sincronizada en Neon Cloud.' });
  } catch (err) {
    console.error('Error en /api/saves/cloud-save:', err.message);
    res.status(500).json({ error: 'No se pudo guardar en la nube. Intenta de nuevo.' });
  }
});

// Caché en memoria para búsquedas instantáneas (TTL: 45 segundos)
const userSearchCache = new Map();

// Buscar si una cuenta existe por nombre o ID antes de agregarla (optimizado e indexado)
app.get('/api/users/search', async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.json({ found: false });
  const key = q.toLowerCase();
  const cached = userSearchCache.get(key);
  if (cached && Date.now() < cached.exp) {
    res.setHeader('X-Cache', 'HIT');
    return res.json(cached.data);
  }
  if (!process.env.DATABASE_URL) return res.json({ found: true, user: { nick: q, id: null } });
  try {
    const r = await pool.query(
      'SELECT id, username, player_id, created_at FROM users WHERE lower(username) = $1 OR lower(player_id) = $1 LIMIT 1',
      [key]
    );
    let data;
    if (!r.rows.length) {
      data = { found: false };
    } else {
      const u = r.rows[0];
      data = { found: true, user: { nick: u.username, id: u.player_id || ('CX-' + u.id), createdAt: u.created_at } };
    }
    userSearchCache.set(key, { data, exp: Date.now() + 45000 });
    if (userSearchCache.size > 200) {
      const oldest = userSearchCache.keys().next().value;
      userSearchCache.delete(oldest);
    }
    res.setHeader('X-Cache', 'MISS');
    return res.json(data);
  } catch (err) {
    return res.status(500).json({ error: 'Error al buscar usuario.' });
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
// Sincronización acumulativa de estadísticas por partida.
// El bloqueo de fila hace que dos dispositivos puedan fusionar en paralelo sin pisarse.
app.post('/api/saves/match-ledger', saveRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const userId = Number(auth.id);
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    return res.status(401).json({ error: 'La sesión no identifica una cuenta válida.' });
  }

  let incoming;
  try {
    incoming = normalizeMatchLedger(req.body?.ledger);
  } catch (err) {
    return res.status(400).json({ error: err.message || 'El registro de partidas no es válido.' });
  }

  let client;
  let transactionStarted = false;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    transactionStarted = true;
    const emptyLedger = JSON.stringify({ version: 1, legacy: {}, runs: {} });
    const inserted = await client.query(
      "INSERT INTO cloud_saves (user_id, save_slot, save_data) VALUES ($1, 'stats-ledger', $2::jsonb) ON CONFLICT (user_id, save_slot) DO NOTHING RETURNING user_id",
      [userId, emptyLedger]
    );
    const current = await client.query(
      "SELECT save_data FROM cloud_saves WHERE user_id = $1 AND save_slot = 'stats-ledger' FOR UPDATE",
      [userId]
    );
    if (!current.rows.length) throw new Error('No se pudo bloquear el registro de estadísticas.');
    let currentLedger;
    if (inserted.rowCount === 1) {
      // Migración de lectura única: el agregado anterior se conserva como base,
      // y a partir de aquí solo se suman registros de partidas identificadas.
      const legacy = await client.query(
        "SELECT save_data FROM cloud_saves WHERE user_id = $1 AND save_slot = 'stats' LIMIT 1",
        [userId]
      );
      currentLedger = normalizeMatchLedger({
        version: 1,
        legacy: legacy.rows[0]?.save_data?.stats || {},
        runs: {}
      });
    } else {
      currentLedger = normalizeMatchLedger(current.rows[0].save_data);
    }
    const merged = mergeMatchLedgers(currentLedger, incoming);
    await client.query(
      "UPDATE cloud_saves SET save_data = $2::jsonb, updated_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND save_slot = 'stats-ledger'",
      [userId, JSON.stringify(merged)]
    );
    await client.query('COMMIT');
    transactionStarted = false;
    return res.json({ success: true, ledger: merged });
  } catch (err) {
    if (client && transactionStarted) {
      try { await client.query('ROLLBACK'); } catch (_) { /* conservar el error original */ }
    }
    console.error('Error en /api/saves/match-ledger:', err.message);
    if (err instanceof RangeError) {
      return res.status(413).json({ error: err.message || 'El registro combinado supera el tamaño permitido.' });
    }
    return res.status(500).json({ error: 'No se pudieron fusionar las estadísticas.' });
  } finally {
    client?.release();
  }
});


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

app.get('/api/verified', (req, res) => {
  const nicks = String(process.env.VERIFIED_NICKS || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  res.json({ ids: [], nicks });
});

// Disponibilidad de un nombre ("name") o apodo ("nick") para un jugador
app.get('/api/identity/check', async (req, res) => {
  const field = String(req.query.field || '');
  const value = String(req.query.value || '').trim();
  const id = String(req.query.id || '');
  if (!['name', 'nick'].includes(field) || !value) return res.json({ available: false });
  if (!process.env.DATABASE_URL) return res.json({ available: true });
  try {
    const claim = await pool.query(
      'SELECT player_id FROM identity_claims WHERE field = $1 AND lower(value) = lower($2) LIMIT 1',
      [field, value]
    );
    if (claim.rows.length && claim.rows[0].player_id !== id) return res.json({ available: false });
    if (field === 'nick') {
      const acc = await pool.query('SELECT 1 FROM users WHERE lower(username) = lower($1) LIMIT 1', [value]);
      if (acc.rows.length) return res.json({ available: false });
    }
    res.json({ available: true });
  } catch (err) {
    res.status(500).json({ available: false });
  }
});

// Reclama nombre y apodo usando exclusivamente la identidad vinculada a la sesión.
app.post('/api/identity/claim', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;

  const fields = {};
  for (const field of ['name', 'nick']) {
    const value = String((req.body || {})[field] || '').trim();
    if (value.length > 40) return res.status(400).json({ success: false, error: 'Nombre demasiado largo.' });
    if (value) fields[field] = value;
  }
  if (!Object.keys(fields).length) {
    return res.status(400).json({ success: false, error: 'Falta el nombre o apodo.' });
  }

  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const account = await client.query(
      'SELECT player_id FROM users WHERE id = $1 FOR UPDATE',
      [auth.id]
    );
    const playerId = String(account.rows[0]?.player_id || '').trim();
    if (!playerId || !PLAYER_ID_RE.test(playerId)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, error: 'La cuenta no tiene un ID de jugador vinculado.' });
    }

    for (const [field, value] of Object.entries(fields)) {
      const taken = await client.query(
        'SELECT 1 FROM identity_claims WHERE field = $1 AND lower(value) = lower($2) AND player_id <> $3 LIMIT 1',
        [field, value, playerId]
      );
      if (taken.rows.length) {
        await client.query('ROLLBACK');
        return res.status(409).json({ success: false, error: 'Ese nombre o apodo ya está en uso.' });
      }
    }

    await client.query('DELETE FROM identity_claims WHERE player_id = $1', [playerId]);
    for (const [field, value] of Object.entries(fields)) {
      await client.query(
        'INSERT INTO identity_claims (player_id, field, value) VALUES ($1, $2, $3)',
        [playerId, field, value]
      );
    }
    await client.query('COMMIT');
    return res.json({ success: true });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error('Error en /api/identity/claim:', err.message);
    return res.status(500).json({ success: false });
  } finally {
    if (client) client.release();
  }
});

// ========================================================
// TIENDA (monedas y artículos). Los precios viven SOLO en el servidor.
// ========================================================
const SHOP_PRICES = {
  neon: 200, gold: 350, crimson: 250, toxic: 180, void: 400, ice: 180,
  nv_scope: 350
};
const SHOP_BANNERS = new Set(['default', 'neon', 'gold', 'crimson', 'toxic', 'void', 'ice']);
const DAILY_COINS = 100;

async function shopState(userId) {
  const u = await pool.query('SELECT coins, banner_id, daily_claim FROM users WHERE id = $1', [userId]);
  if (!u.rows.length) return null;
  const owned = await pool.query('SELECT item_id FROM shop_owned WHERE user_id = $1', [userId]);
  const today = new Date().toISOString().slice(0, 10);
  const claimed = u.rows[0].daily_claim ? new Date(u.rows[0].daily_claim).toISOString().slice(0, 10) === today : false;
  return {
    coins: u.rows[0].coins ?? 350,
    banner: u.rows[0].banner_id || 'default',
    owned: owned.rows.map((r) => r.item_id),
    dailyClaimedToday: claimed
  };
}

// Estado de la tienda del jugador (monedas, artículos, banner)
app.get('/api/shop/state', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const st = await shopState(auth.id);
    if (!st) return res.status(404).json({ error: 'Cuenta no encontrada.' });
    res.json(st);
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cargar la tienda.' });
  }
});

// Compra un artículo: el precio lo decide el servidor, no el navegador
app.post('/api/shop/buy', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const itemId = String((req.body || {}).itemId || '');
  const price = SHOP_PRICES[itemId];
  if (price === undefined) return res.status(400).json({ error: 'Ese artículo no está en la tienda.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    // Serializa compras de la misma cuenta para impedir doble cobro por solicitudes simultáneas.
    const account = await client.query('SELECT coins FROM users WHERE id = $1 FOR UPDATE', [auth.id]);
    if (!account.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Cuenta no encontrada.' });
    }
    const owned = await client.query('SELECT 1 FROM shop_owned WHERE user_id = $1 AND item_id = $2', [auth.id, itemId]);
    if (owned.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ya tienes este artículo.' });
    }
    if (Number(account.rows[0].coins) < price) {
      await client.query('ROLLBACK');
      return res.status(402).json({ error: 'No tienes suficientes monedas.' });
    }
    const debit = await client.query(
      'UPDATE users SET coins = coins - $2 WHERE id = $1 RETURNING coins',
      [auth.id, price]
    );
    await client.query('INSERT INTO shop_owned (user_id, item_id) VALUES ($1, $2)', [auth.id, itemId]);
    await client.query('COMMIT');
    return res.json({ success: true, coins: debit.rows[0].coins, itemId });
  } catch (err) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) {}
    }
    return res.status(500).json({ error: 'No se pudo completar la compra.' });
  } finally {
    if (client) client.release();
  }
});

// Equipa un banner que ya es tuyo
app.post('/api/shop/equip', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const bannerId = String((req.body || {}).bannerId || 'default');
  if (!SHOP_BANNERS.has(bannerId)) return res.status(400).json({ error: 'Banner no válido.' });
  try {
    if (bannerId !== 'default') {
      const owned = await pool.query('SELECT 1 FROM shop_owned WHERE user_id = $1 AND item_id = $2', [auth.id, bannerId]);
      if (!owned.rows.length) return res.status(403).json({ error: 'No tienes ese banner.' });
    }
    await pool.query('UPDATE users SET banner_id = $2 WHERE id = $1', [auth.id, bannerId]);
    res.json({ success: true, banner: bannerId });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo equipar el banner.' });
  }
});

// Monedas diarias: una vez por día (fecha del servidor)
app.post('/api/shop/daily-claim', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const r = await pool.query(
      `UPDATE users SET coins = coins + $2, daily_claim = CURRENT_DATE
       WHERE id = $1 AND (daily_claim IS NULL OR daily_claim < CURRENT_DATE)
       RETURNING coins`,
      [auth.id, DAILY_COINS]
    );
    if (!r.rows.length) return res.status(409).json({ error: 'Ya reclamaste las monedas de hoy.' });
    res.json({ success: true, coins: r.rows[0].coins, added: DAILY_COINS });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo reclamar.' });
  }
});

// Solicitud de amistad (el usuario que envía se toma de la sesión; el destinatario es un apodo)
app.post('/api/friends/request', friendRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const to = String((req.body || {}).to || '').trim();
  if (!to) return res.status(400).json({ error: 'Falta el destinatario.' });
  if (to.length > 40) return res.status(400).json({ error: 'Destinatario no válido.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const sender = await client.query('SELECT username FROM users WHERE id = $1 LIMIT 1', [auth.id]);
    if (!sender.rows.length) {
      await client.query('ROLLBACK');
      return res.status(401).json({ error: 'La cuenta ya no está disponible.' });
    }
    const requesterName = String(sender.rows[0].username || '').trim();
    if (!requesterName) {
      await client.query('ROLLBACK');
      return res.status(401).json({ error: 'La cuenta no tiene un nombre válido.' });
    }
    const recipient = await client.query(
      'SELECT id, username FROM users WHERE lower(username) = lower($1) ORDER BY id LIMIT 2',
      [to]
    );
    if (!recipient.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'No existe ese jugador.' });
    }
    if (recipient.rows.length !== 1) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ese apodo no identifica una cuenta única.' });
    }
    const target = recipient.rows[0];
    if (Number(target.id) === Number(auth.id)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'No puedes agregarte a ti mismo.' });
    }
    // Serializa solicitudes entre el mismo par de cuentas para evitar duplicados simultáneos.
    const firstId = Math.min(Number(auth.id), Number(target.id));
    const secondId = Math.max(Number(auth.id), Number(target.id));
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [firstId, secondId]);
    const existing = await client.query(
      `SELECT status, from_name, to_name FROM friend_requests
       WHERE (from_user_id = $1 AND to_user_id = $2)
          OR (from_user_id = $2 AND to_user_id = $1)
       ORDER BY created_at DESC LIMIT 1`,
      [auth.id, target.id]
    );
    if (existing.rows.length) {
      const row = existing.rows[0];
      if (row.status === 'aceptada') {
        await client.query('COMMIT');
        return res.json({ success: true, status: 'aceptada' });
      }
      if (row.status === 'enviada') {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: row.from_name.toLowerCase() === String(requesterName).toLowerCase()
          ? 'Ya enviaste una solicitud a ese jugador.'
          : 'Ese jugador ya te envió una solicitud.' });
      }
    }
    await client.query(
      'INSERT INTO friend_requests (from_user_id, to_user_id, from_name, to_name, status) VALUES ($1, $2, $3, $4, \'enviada\')',
      [auth.id, target.id, requesterName, target.username]
    );
    await client.query('COMMIT');
    return res.json({ success: true, status: 'enviada' });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    return res.status(500).json({ error: 'No se pudo enviar la solicitud.' });
  } finally {
    if (client) client.release();
  }
});

// ========================================================
// CLANES (tabla real). Un jugador solo puede estar en un clan.
// ========================================================
const CLAN_KEYS_OK = /^[A-Za-z0-9_ -]{3,40}$/;
const CLAN_TAG_OK = /^[A-Za-z0-9]{2,6}$/;

app.get('/api/clans', async (req, res) => {
  if (!requireDB(res)) return;
  try {
    const r = await pool.query(`
      SELECT c.id, c.name, c.tag, c.level, c.max_members AS max, c.buff, c.description AS desc,
             (SELECT COUNT(*) FROM clan_members m WHERE m.clan_id = c.id)::int AS count,
             COALESCE((SELECT array_agg(u.username ORDER BY u.username) FROM clan_members m JOIN users u ON u.id = m.user_id WHERE m.clan_id = c.id), '{}') AS members
      FROM clans c ORDER BY c.created_at`);
    res.json({ clans: r.rows });
  } catch (err) {
    res.status(500).json({ error: 'No se pudieron cargar los clanes.' });
  }
});

app.post('/api/clans', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const b = req.body || {};
  const name = String(b.name || '').trim();
  const tag = String(b.tag || '').trim().toUpperCase();
  const desc = String(b.desc || '').trim().slice(0, 160);
  if (!CLAN_KEYS_OK.test(name)) return res.status(400).json({ error: 'El nombre del clan debe tener de 3 a 40 caracteres.' });
  if (!CLAN_TAG_OK.test(tag)) return res.status(400).json({ error: 'La etiqueta debe tener de 2 a 6 letras o números.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const inClan = await client.query('SELECT 1 FROM clan_members WHERE user_id = $1', [auth.id]);
    if (inClan.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ya perteneces a un clan. Sal de él primero.' });
    }
    const c = await client.query(
      'INSERT INTO clans (name, tag, leader_id, description) VALUES ($1, $2, $3, $4) RETURNING id',
      [name, tag, auth.id, desc]
    );
    await client.query('INSERT INTO clan_members (user_id, clan_id) VALUES ($1, $2)', [auth.id, c.rows[0].id]);
    await client.query('COMMIT');
    return res.status(201).json({ success: true, id: c.rows[0].id });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    return res.status(err.code === '23505' ? 409 : 500).json({ error: err.code === '23505' ? 'Ese nombre, etiqueta o membresía ya existe.' : 'No se pudo crear el clan.' });
  } finally {
    if (client) client.release();
  }
});

app.post('/api/clans/join', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const clanId = Number((req.body || {}).clanId);
  if (!Number.isSafeInteger(clanId) || clanId <= 0) return res.status(400).json({ error: 'Clan no válido.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    // Bloquear la fila del clan serializa las entradas y evita superar max_members.
    const clan = await client.query('SELECT id, max_members FROM clans WHERE id = $1 FOR UPDATE', [clanId]);
    if (!clan.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'El clan no existe.' });
    }
    const inClan = await client.query('SELECT 1 FROM clan_members WHERE user_id = $1', [auth.id]);
    if (inClan.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ya perteneces a un clan.' });
    }
    const count = await client.query('SELECT COUNT(*)::int AS total FROM clan_members WHERE clan_id = $1', [clanId]);
    if (count.rows[0].total >= clan.rows[0].max_members) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'El clan está lleno.' });
    }
    await client.query('INSERT INTO clan_members (user_id, clan_id) VALUES ($1, $2)', [auth.id, clanId]);
    await client.query('COMMIT');
    return res.json({ success: true, clanId });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    return res.status(err.code === '23505' ? 409 : 500).json({ error: err.code === '23505' ? 'Ya perteneces a un clan.' : 'No se pudo unir al clan.' });
  } finally {
    if (client) client.release();
  }
});

app.post('/api/clans/leave', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const r = await client.query('DELETE FROM clan_members WHERE user_id = $1 RETURNING clan_id', [auth.id]);
    if (!r.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'No perteneces a ningún clan.' });
    }
    // La limpieza ocurre dentro de la misma transacción que la salida.
    await client.query(
      'DELETE FROM clans c WHERE c.id = $1 AND NOT EXISTS (SELECT 1 FROM clan_members m WHERE m.clan_id = c.id)',
      [r.rows[0].clan_id]
    );
    await client.query('COMMIT');
    return res.json({ success: true });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    return res.status(500).json({ error: 'No se pudo salir del clan.' });
  } finally {
    if (client) client.release();
  }
});

app.get('/api/clans/mine', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const r = await pool.query('SELECT c.id, c.name, c.tag, c.level, c.buff, c.description AS desc FROM clan_members m JOIN clans c ON c.id = m.clan_id WHERE m.user_id = $1', [auth.id]);
    res.json({ clan: r.rows[0] || null });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cargar tu clan.' });
  }
});

// ========================================================
// AMIGOS: listar y responder solicitudes
// ========================================================
app.get('/api/friends', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const r = await pool.query(
      `SELECT COALESCE(sender.username, fr.from_name) AS from_name,
              COALESCE(recipient.username, fr.to_name) AS to_name,
              COALESCE(sender.player_id, '') AS from_id,
              COALESCE(recipient.player_id, '') AS to_id,
              fr.status
       FROM friend_requests fr
       LEFT JOIN users sender ON sender.id = fr.from_user_id
       LEFT JOIN users recipient ON recipient.id = fr.to_user_id
       WHERE fr.from_user_id = $1 OR fr.to_user_id = $1
       ORDER BY fr.created_at DESC LIMIT 200`, [auth.id]);
    res.json({ friends: r.rows });
  } catch (err) {
    res.status(500).json({ error: 'No se pudieron cargar los amigos.' });
  }
});

// Eliminar una amistad o solicitud: siempre se resuelve por IDs de cuenta, nunca por nombre ambiguo.
app.post('/api/friends/remove', friendRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const name = String((req.body || {}).name || '').trim();
  if (!name || name.length > 40) return res.status(400).json({ error: 'Jugador no válido.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const target = await client.query(
      'SELECT id FROM users WHERE lower(username) = lower($1) ORDER BY id LIMIT 2',
      [name]
    );
    if (target.rows.length !== 1) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'No se encontró una cuenta única para ese jugador.' });
    }
    const targetId = Number(target.rows[0].id);
    if (!Number.isSafeInteger(targetId) || targetId <= 0 || targetId === Number(auth.id)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'No puedes eliminar esa relación.' });
    }
    const removed = await removeFriendRelation(client, auth.id, targetId);
    await client.query('COMMIT');
    res.json({ success: true, removed: removed.rowCount || 0 });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    res.status(500).json({ error: 'No se pudo eliminar la amistad.' });
  } finally {
    if (client) client.release();
  }
});

app.post('/api/friends/respond', friendRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const from = String((req.body || {}).from || '');
  const accept = !!(req.body || {}).accept;
  try {
    const sender = await pool.query(
      'SELECT id FROM users WHERE lower(username) = lower($1) ORDER BY id LIMIT 2',
      [from]
    );
    if (sender.rows.length !== 1) {
      return res.status(404).json({ error: 'No hay una cuenta única para esa solicitud.' });
    }
    const r = await pool.query(
      `UPDATE friend_requests SET status = $3
       WHERE from_user_id = $1 AND to_user_id = $2 AND status = 'enviada' RETURNING id`,
      [sender.rows[0].id, auth.id, accept ? 'aceptada' : 'rechazada']);
    if (!r.rows.length) return res.status(404).json({ error: 'No hay solicitud pendiente de ese jugador.' });
    res.json({ success: true, status: accept ? 'aceptada' : 'rechazada' });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo responder.' });
  }
});

// ========================================================
// CORREO: 💰 Bolsa de Oro por correos (solo cuentas verificadas)
// ========================================================
app.get('/api/mail', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const u = await pool.query('SELECT gold, verified FROM users WHERE id = $1', [auth.id]);
    if (!u.rows.length) return res.status(404).json({ error: 'Cuenta no encontrada.' });
    const m = await pool.query(
      'SELECT id, subject, gold, claimed FROM mails WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50',
      [auth.id]
    );
    res.json({ gold: u.rows[0].gold | 0, verified: !!u.rows[0].verified, mails: m.rows });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cargar el correo.' });
  }
});

app.post('/api/mail/claim', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const id = Number((req.body || {}).id);
  if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Correo no válido.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    // Reclamo y abono forman una sola operación: nunca marcar como cobrado sin entregar el oro.
    const m = await client.query(
      'UPDATE mails SET claimed = true WHERE id = $1 AND user_id = $2 AND claimed = false RETURNING gold',
      [id, auth.id]
    );
    if (!m.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ese correo ya fue reclamado o no existe.' });
    }
    const added = Number(m.rows[0].gold) || 0;
    const u = await client.query('UPDATE users SET gold = gold + $1 WHERE id = $2 RETURNING gold', [added, auth.id]);
    if (!u.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Cuenta no encontrada.' });
    }
    await client.query('COMMIT');
    return res.json({ success: true, added, gold: u.rows[0].gold });
  } catch (err) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) {}
    }
    return res.status(500).json({ error: 'No se pudo reclamar.' });
  } finally {
    if (client) client.release();
  }
});

// ========================================================
// DATOS DEL JUGADOR (logros y progreso del navegador, solo claves permitidas)
// ========================================================
const USER_DATA_KEYS = new Set(['cloneXit.achv95.v1', 'cloneXit.friends.v1', 'cloneXit.skills.v1', 'cloneXit.profileExtra.v1', 'cloneXit.stash.v1']);

app.get('/api/data/:key', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const key = String(req.params.key || '');
  if (!USER_DATA_KEYS.has(key)) return res.status(400).json({ error: 'Clave no permitida.' });
  try {
    const r = await pool.query('SELECT value, updated_at FROM user_data WHERE user_id = $1 AND data_key = $2', [auth.id, key]);
    res.json({ value: r.rows[0] ? r.rows[0].value : null, updatedAt: r.rows[0] ? r.rows[0].updated_at : null });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cargar.' });
  }
});

app.put('/api/data/:key', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const key = String(req.params.key || '');
  if (!USER_DATA_KEYS.has(key)) return res.status(400).json({ error: 'Clave no permitida.' });
  const value = (req.body || {}).value;
  if (value === undefined) return res.status(400).json({ error: 'Falta el valor.' });
  if (JSON.stringify(value).length > 200000) return res.status(413).json({ error: 'Datos demasiado grandes.' });
  try {
    await pool.query(
      `INSERT INTO user_data (user_id, data_key, value, updated_at) VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
       ON CONFLICT (user_id, data_key) DO UPDATE SET value = EXCLUDED.value, updated_at = CURRENT_TIMESTAMP`,
      [auth.id, key, JSON.stringify(value)]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo guardar.' });
  }
});

app.get('/api/health', (req, res) => {
  const ready = dbReady && !!process.env.DATABASE_URL;
  res.status(ready ? 200 : 503).json({
    status: ready ? 'online' : 'degraded',
    database: ready ? 'ready' : 'unavailable',
    reason: ready ? null : (dbInitError || 'db_not_configured'),
    game: 'Dead Horizon Multiplayer Server',
    time: new Date()
  });
});

// ========================================================
// 5. MULTIJUGADOR POR SALAS (WEBSOCKETS)
//    Cada jugador entra a una sala-mundo. Movimiento, disparos y chat
//    solo llegan a los jugadores de esa sala.
// ========================================================
const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });
const clients = new Map();   // ws -> { id, username, room }
const rooms = new Map();     // code -> { code, host, members: Set<ws>, spectators: Set<ws>, watchers: Set<ws>, started, createdAt }
const MAX_SPECTATORS = 10;
const MAX_ROOM = 8;
const RECONNECT_GRACE_MS = 45_000;
const globalHistory = []; // últimos 50 mensajes del chat global

function roomCode() {
  const chars = PLAYER_ID_ALPHABET;
  let c;
  do {
    c = 'CX-' + Array.from(crypto.randomBytes(4), (x) => chars[x % chars.length]).join('');
  } while (rooms.has(c));
  return c;
}

function sendTo(ws, data) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
}

function roomMembers(room, exclude = null) {
  return Array.from(room.members).filter((w) => w !== exclude).map((w) => clients.get(w)).filter(Boolean);
}

function broadcastRoom(room, data, exclude = null) {
  const payload = JSON.stringify(data);
  for (const w of room.members) {
    if (w !== exclude && w.readyState === WebSocket.OPEN) w.send(payload);
  }
}

function broadcastRoomUpdate(room) {
  const members = roomMembers(room);
  const names = members.map((p) => p.username);
  const hostMe = members.find((p) => p.id === room.host && !p.disconnectedAt);
  broadcastRoom(room, {
    type: 'room_update', code: room.code,
    host: hostMe ? hostMe.username : '',
    hostId: hostMe ? hostMe.id : null,
    players: names,
    state: buildRoomSnapshot(room, clients)
  });
}

function leaveRoom(ws) {
  const me = clients.get(ws);
  if (!me || !me.room) return;
  const room = rooms.get(me.room);
  me.room = null;
  if (!room) return;
  room.members.delete(ws);
  room.spectators.delete(ws);
  room.watchers.delete(ws);
  if (room.members.size === 0) {
    for (const w of Array.from(room.spectators)) {
      const c = clients.get(w);
      if (c) c.spectating = null;
      sendTo(w, { type: 'spectate_ended', reason: 'room_closed' });
    }
    room.spectators.clear();
    rooms.delete(room.code);
  } else {
    room.revision = (Number(room.revision) || 0) + 1;
    updateZombieStream(room);
    room.host = electRoomHost(room, clients, room.host);
    broadcastRoom(room, { type: 'player_left', id: me.id });
    sendSpectators(room, { type: 'player_left', id: me.id });
    broadcastRoomUpdate(room);
  }
}

function roomPlayers(room) {
  return roomMembers(room).map((p) => ({
    id: p.id, username: p.username,
    x: Number.isFinite(p.x) ? p.x : 0,
    y: Number.isFinite(p.y) ? p.y : 0,
    z: Number.isFinite(p.z) ? p.z : 16,
    yaw: Number.isFinite(p.yaw) ? p.yaw : 0,
    action: 'idle',
    health: typeof p.health === 'number' ? p.health : 100,
    connected: !p.disconnectedAt
  }));
}

// ---------- modo espectador ----------
// spectators: cuentas que ven la partida desde fuera (no cuentan como jugadores).
// watchers: quienes necesitan ver los infectados del otro jugador (espectadores y jugadores caídos).
function sendSpectators(room, data) {
  if (!room || !room.spectators || room.spectators.size === 0) return;
  const payload = JSON.stringify(data);
  for (const w of room.spectators) if (w.readyState === WebSocket.OPEN) w.send(payload);
}

function updateZombieStream(room) {
  const on = room.watchers.size > 0;
  if (room._stream === on) return;
  room._stream = on;
  broadcastRoom(room, { type: 'spec_stream', on });
}

function stopSpectating(ws, reason = 'stop', notify = true) {
  const me = clients.get(ws);
  if (!me || !me.spectating) return;
  const room = rooms.get(me.spectating);
  me.spectating = null;
  if (room) {
    room.spectators.delete(ws);
    room.watchers.delete(ws);
    updateZombieStream(room);
  }
  if (notify) sendTo(ws, { type: 'spectate_ended', reason });
}

function joinRoom(ws, room) {
  const me = clients.get(ws);
  if (!me || !room || rooms.get(room.code) !== room) return false;
  // Repetir la entrada a la misma sala no debe borrar la sala si el jugador era el último miembro.
  if (me.room === room.code && room.members.has(ws)) {
    const players = roomPlayers(room);
    const hostMe = roomMembers(room).find((p) => p.id === room.host);
    const snapshot = buildRoomSnapshot(room, clients);
    sendTo(ws, { type: 'room_joined', code: room.code, host: hostMe ? hostMe.username : me.username, hostId: room.host, players: players.map((p) => p.username), selfId: me.id, state: snapshot });
    sendTo(ws, { type: 'init', selfId: me.id, players: players.filter((p) => p.id !== me.id), room: snapshot });
    return true;
  }
  leaveRoom(ws);
  // Si la salida anterior cerró esta misma sala, nunca insertar en una referencia huérfana.
  if (rooms.get(room.code) !== room) return false;
  room.members.add(ws);
  me.room = room.code;
  me.roomJoinedAt = Date.now();
  me.disconnectedAt = null;
  if (!Number.isSafeInteger(room.revision)) room.revision = 0;
  room.revision += 1;
  const players = roomPlayers(room);
  const hostMe = roomMembers(room).find((p) => p.id === room.host);
  const snapshot = buildRoomSnapshot(room, clients);
  sendTo(ws, { type: 'room_joined', code: room.code, host: hostMe ? hostMe.username : me.username, hostId: room.host, players: players.map((p) => p.username), selfId: me.id, state: snapshot });
  sendTo(ws, { type: 'init', selfId: me.id, players: players.filter((p) => p.id !== me.id), room: snapshot });
  const joinedPayload = { type: 'player_joined', player: {
    id: me.id, username: me.username,
    x: Number.isFinite(me.x) ? me.x : 0,
    y: Number.isFinite(me.y) ? me.y : 0,
    z: Number.isFinite(me.z) ? me.z : 16,
    yaw: Number.isFinite(me.yaw) ? me.yaw : 0,
    action: 'idle',
    health: Number.isFinite(me.health) ? Math.max(0, Math.min(100, me.health)) : 100,
    seq: Number.isSafeInteger(me.stateSeq) ? me.stateSeq : 0,
    connected: true
  } };
  broadcastRoom(room, joinedPayload, ws);
  sendSpectators(room, joinedPayload);
  if (room.watchers.size > 0) sendTo(ws, { type: 'spec_stream', on: true });
  broadcastRoomUpdate(room);
  return true;
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  const id = 'p_' + crypto.randomBytes(4).toString('hex');
  clients.set(ws, { id, username: 'Superviviente', room: null, friends: new Set(), x: 0, y: 0, z: 16, yaw: 0 });
  sendTo(ws, { type: 'init', selfId: id, players: [] });

  ws.on('message', async (message) => {
    let msg;
    try { msg = JSON.parse(message); } catch (e) { return; }
    const me = clients.get(ws);
    if (!me) return;
    if (!me.joined && msg.type !== 'join' && msg.type !== 'ping') return;

    if (msg.type === 'join') {
      // Una conexión solo puede fijar su identidad una vez.
      if (me.joined) return;
      const suppliedToken = String(msg.token || '').trim();
      if (suppliedToken) {
        try {
          if (!dbReady) throw new Error('Database unavailable');
          const identity = await resolveSocketIdentity(suppliedToken, {
            verify: (token) => jwt.verify(token, JWT_SECRET),
            findUser: async (accountId) => {
              const result = await pool.query(
                'SELECT id, username FROM users WHERE id = $1 LIMIT 1',
                [accountId]
              );
              return result.rows[0] || null;
            }
          });
          if (clients.get(ws) !== me || ws.readyState !== WebSocket.OPEN) return;
          me.accountId = identity.accountId;
          me.username = identity.username;
          me.authenticated = true;
        } catch (e) {
          sendTo(ws, { type: 'auth_error', error: 'Sesión no válida. Vuelve a iniciar sesión.' });
          ws.close(4001, 'Invalid authentication');
          return;
        }
      } else {
        // Los invitados no pueden elegir el nombre de una cuenta existente.
        me.username = 'Invitado_' + me.id.slice(-6);
        me.authenticated = false;
      }
      me.joined = true;
      me.avatar = String(msg.avatar || me.avatar || '').slice(0, 16);
      const resumed = me.authenticated
        ? rebindDisconnectedSession({ socket: ws, client: me, clients, rooms, now: Date.now() })
        : null;
      sendTo(ws, { type: 'global_history', messages: globalHistory });
      if (resumed && resumed.room) {
        const room = resumed.room;
        const snapshot = buildRoomSnapshot(room, clients);
        const players = roomPlayers(room);
        const hostMe = roomMembers(room).find((p) => p.id === room.host && !p.disconnectedAt);
        sendTo(ws, { type: 'room_joined', code: room.code, host: hostMe ? hostMe.username : '', hostId: room.host, players: players.map((p) => p.username), selfId: me.id, resumed: true, state: snapshot });
        sendTo(ws, { type: 'init', selfId: me.id, players: players.filter((p) => p.id !== me.id), room: snapshot });
        broadcastRoom(room, { type: 'player_reconnected', id: me.id, username: me.username, state: snapshot }, ws);
        broadcastRoomUpdate(room);
      }
      return;
    }

    // ---------- chat global ----------
    if (msg.type === 'global_chat') {
      const text = String(msg.text || '').trim().slice(0, 200);
      if (!text) return;
      const entry = { username: me.username, avatar: me.avatar, text, ts: Date.now() };
      globalHistory.push(entry);
      if (globalHistory.length > 50) globalHistory.shift();
      const payload = JSON.stringify({ type: 'global_chat', ...entry });
      for (const w of clients.keys()) {
        if (w.readyState === WebSocket.OPEN) w.send(payload);
      }
      return;
    }

    // ---------- mensajes privados (guardados; notifican si está conectado) ----------
    if (msg.type === 'dm') {
      if (!me.authenticated || !Number.isSafeInteger(Number(me.accountId))) {
        return sendTo(ws, { type: 'dm_error', error: 'Inicia sesión para enviar mensajes privados.' });
      }
      const to = String(msg.to || '').trim().slice(0, 40);
      const text = String(msg.text || '').trim().slice(0, 300);
      if (!to || !text) return;
      let recipient;
      try {
        const lookup = await pool.query(
          'SELECT id, username FROM users WHERE lower(username) = lower($1) LIMIT 2',
          [to]
        );
        if (lookup.rows.length !== 1) {
          return sendTo(ws, { type: 'dm_error', error: lookup.rows.length ? 'El nombre del destinatario no es único.' : 'No existe ese jugador.' });
        }
        recipient = lookup.rows[0];
        if (Number(recipient.id) === Number(me.accountId)) {
          return sendTo(ws, { type: 'dm_error', error: 'No puedes escribirte a ti mismo.' });
        }
        await pool.query(
          'INSERT INTO direct_messages (from_user_id, to_user_id, from_name, to_name, text) VALUES ($1, $2, $3, $4, $5)',
          [me.accountId, recipient.id, me.username, recipient.username, text]
        );
      } catch (err) {
        return sendTo(ws, { type: 'dm_error', error: 'No se pudo guardar el mensaje.' });
      }
      const entry = { type: 'dm', from: me.username, avatar: me.avatar, to: recipient.username, text, ts: Date.now() };
      let delivered = false;
      for (const [w, c] of clients) {
        if (Number(c.accountId) === Number(recipient.id) && c.authenticated && w.readyState === WebSocket.OPEN) {
          w.send(JSON.stringify(entry));
          delivered = true;
        }
      }
      sendTo(ws, { ...entry, delivered });
      return;
    }

    if (msg.type === 'dm_history') {
      const other = String(msg.with || '').trim().slice(0, 40);
      if (!me.authenticated || !other || !process.env.DATABASE_URL) {
        return sendTo(ws, { type: 'dm_history', with: other, messages: [] });
      }
      try {
        const lookup = await pool.query(
          'SELECT id, username FROM users WHERE lower(username) = lower($1) LIMIT 2',
          [other]
        );
        if (lookup.rows.length !== 1) {
          return sendTo(ws, { type: 'dm_error', error: 'No se encontró una cuenta única para esa conversación.' });
        }
        const otherId = Number(lookup.rows[0].id);
        const r = await pool.query(
          `SELECT from_name, to_name, text, created_at FROM direct_messages
           WHERE (from_user_id = $1 AND to_user_id = $2)
              OR (from_user_id = $2 AND to_user_id = $1)
           ORDER BY created_at DESC LIMIT 50`,
          [me.accountId, otherId]
        );
        sendTo(ws, { type: 'dm_history', with: other, messages: r.rows.reverse().map((x) => ({
          from: x.from_name, to: x.to_name, text: x.text, ts: new Date(x.created_at).getTime()
        })) });
      } catch (err) {
        sendTo(ws, { type: 'dm_error', error: 'No se pudo cargar la conversación.' });
      }
      return;
    }

    if (msg.type === 'room_list') {
      const list = Array.from(rooms.values())
        .filter((r) => r.members.size > 0)
        .map((r) => ({ code: r.code, count: r.members.size, names: roomMembers(r).map((p) => p.username).slice(0, 8) }));
      sendTo(ws, { type: 'room_list', rooms: list });
      return;
    }

    if (msg.type === 'room_create') {
      const room = { code: roomCode(), host: me.id, members: new Set(), spectators: new Set(), watchers: new Set(), started: false, revision: 1, zombies: [], zombieSeq: 0, zombieUpdatedAt: 0, createdAt: Date.now() };
      rooms.set(room.code, room);
      joinRoom(ws, room);
      return;
    }

    if (msg.type === 'room_join') {
      const code = String(msg.code || '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) return sendTo(ws, { type: 'room_error', error: 'Esa sala no existe o ya se cerró.' });
      const admission = checkRoomAdmission(
        Array.from(room.members, (memberWs) => [memberWs, clients.get(memberWs)]),
        { socket: ws, accountId: me.accountId, authenticated: me.authenticated },
        MAX_ROOM
      );
      if (admission.reason === 'duplicate_account') {
        return sendTo(ws, { type: 'room_error', error: 'Esta cuenta ya tiene una sesión dentro de esa sala.' });
      }
      if (admission.reason === 'full') return sendTo(ws, { type: 'room_error', error: 'La sala está llena.' });
      if (!joinRoom(ws, room)) return sendTo(ws, { type: 'room_error', error: 'La sala cambió mientras intentabas entrar. Actualiza la lista.' });
      return;
    }

    if (msg.type === 'room_leave') {
      leaveRoom(ws);
      sendTo(ws, { type: 'room_left' });
      return;
    }

    // ---------- ver la partida de un amigo en vivo ----------
    // Lista de amigos del jugador (solo nombres): sirve para decidir quién puede verle la partida
    if (msg.type === 'set_friends') {
      const names = Array.isArray(msg.names) ? msg.names : [];
      me.friends = new Set(names.slice(0, 300).map((n) => String(n || '').trim().toLowerCase()).filter(Boolean));
      return;
    }

    if (msg.type === 'spectate_friend') {
      const wanted = String(msg.target || '').trim().toLowerCase();
      if (!wanted) return;
      if (!me.authenticated || !Number.isSafeInteger(Number(me.accountId))) {
        return sendTo(ws, { type: 'spectate_error', error: 'Inicia sesión para usar el modo espectador.' });
      }
      if (wanted === me.username.toLowerCase()) return sendTo(ws, { type: 'spectate_error', error: 'No puedes verte a ti mismo.' });
      const matches = [];
      for (const [w, c] of clients) {
        if (w !== ws && c.username.toLowerCase() === wanted && c.room && c.authenticated) matches.push([w, c]);
      }
      if (matches.length !== 1) {
        return sendTo(ws, { type: 'spectate_error', error: matches.length ? 'Hay varias cuentas con ese nombre; no se puede identificar al jugador.' : 'Ese jugador no está en una partida ahora.' });
      }
      const [targetWs, target] = matches[0];
      const troom = rooms.get(target.room);
      if (!troom) return sendTo(ws, { type: 'spectate_error', error: 'Ese jugador no está en una partida ahora.' });
      // La autorización se consulta en la base de datos; no se confía en la lista enviada por el navegador.
      try {
        const friendship = await pool.query(
          `SELECT 1 FROM friend_requests
           WHERE status = 'aceptada'
             AND ((from_user_id = $1 AND to_user_id = $2)
               OR (from_user_id = $2 AND to_user_id = $1))
           LIMIT 1`,
          [target.accountId, me.accountId]
        );
        if (!friendship.rows.length) {
          return sendTo(ws, { type: 'spectate_error', error: 'Solo puedes ver partidas de jugadores que sean tus amigos.' });
        }
        // Revalidar ambos sockets después del await para no adjuntar conexiones cerradas o movidas.
        if (clients.get(ws) !== me || ws.readyState !== WebSocket.OPEN ||
            clients.get(targetWs) !== target || target.room !== troom.code ||
            rooms.get(troom.code) !== troom) return;
      } catch (err) {
        return sendTo(ws, { type: 'spectate_error', error: 'No se pudo verificar la amistad.' });
      }
      if (!troom.started) return sendTo(ws, { type: 'spectate_error', error: 'Su partida todavía no empezó.' });
      if (troom.spectators.size >= MAX_SPECTATORS) return sendTo(ws, { type: 'spectate_error', error: 'Ya hay demasiados espectadores en esa partida.' });
      stopSpectating(ws, 'switch', false);
      leaveRoom(ws);
      troom.spectators.add(ws);
      troom.watchers.add(ws);
      me.spectating = troom.code;
      sendTo(ws, { type: 'spectate_started', code: troom.code, target: target.username, targetId: target.id, players: roomPlayers(troom) });
      sendTo(targetWs, { type: 'spectated_by', username: me.username });
      updateZombieStream(troom);
      return;
    }

    if (msg.type === 'spectate_stop') {
      stopSpectating(ws, 'stop');
      return;
    }

    const room = me.room ? rooms.get(me.room) : null;
    if (!room) return; // sin sala no hay sincronización

    // Solo el anfitrión puede publicar el estado autoritativo de infectados.
    // El servidor valida y conserva la última instantánea para entradas y reconexiones.
    if (msg.type === 'zombie_state') {
      const accepted = acceptHostZombieSnapshot(room, me.id, msg.z, Date.now());
      if (!accepted) return;
      broadcastRoom(room, {
        type: 'zombie_state', hostId: me.id, seq: accepted.seq, z: accepted.zombies
      }, ws);
      return;
    }

    // Un jugador caído pide ver los infectados del compañero al que observa
    if (msg.type === 'spec_watch') {
      if (msg.on) room.watchers.add(ws); else room.watchers.delete(ws);
      updateZombieStream(room);
      return;
    }

    // Instantánea de infectados cercanos (solo se reenvía a quien la pidió)
    if (msg.type === 'spec_zombies') {
      if (!room.watchers.size || !Array.isArray(msg.z)) return;
      const payload = JSON.stringify({ type: 'spec_zombies', id: me.id, z: msg.z.slice(0, 40) });
      for (const w of room.watchers) if (w !== ws && w.readyState === WebSocket.OPEN) w.send(payload);
      return;
    }

    // Iniciar partida: avisa a todos los de la sala (aunque sea un solo jugador)
    if (msg.type === 'room_start') {
      if (room.host !== me.id || me.disconnectedAt) {
        return sendTo(ws, { type: 'room_error', error: 'Solo el anfitrión actual puede iniciar la partida.' });
      }
      room.started = true;
      room.revision = (Number(room.revision) || 0) + 1;
      const state = buildRoomSnapshot(room, clients);
      broadcastRoom(room, { type: 'room_started', code: room.code, by: me.username, members: roomMembers(room).map((p) => p.username), state });
      return;
    }

    if (msg.type === 'move') {
      const coords = [msg.x, msg.y, msg.z, msg.yaw];
      if (!coords.every((v) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 100000)) return;
      me.x = msg.x; me.y = msg.y; me.z = msg.z; me.yaw = msg.yaw;
      me.stateSeq = Number.isSafeInteger(me.stateSeq) ? me.stateSeq + 1 : 1;
      if (typeof msg.health === 'number' && Number.isFinite(msg.health)) me.health = Math.max(0, Math.min(100, msg.health));
      const action = typeof msg.action === 'string' ? msg.action.slice(0, 24) : 'idle';
      const movedPayload = { type: 'player_moved', id: me.id, seq: me.stateSeq, x: me.x, y: me.y, z: me.z, yaw: me.yaw, action, health: me.health };
      broadcastRoom(room, movedPayload, ws);
      sendSpectators(room, movedPayload);
      return;
    }

    if (msg.type === 'shoot') {
      const validVector = (v) => v && typeof v === 'object' &&
        ['x', 'y', 'z'].every((k) => typeof v[k] === 'number' && Number.isFinite(v[k]) && Math.abs(v[k]) <= 100000);
      if (!validVector(msg.origin) || !validVector(msg.direction)) return;
      broadcastRoom(room, {
        type: 'player_shoot', id: me.id, origin: msg.origin,
        direction: msg.direction, weapon: String(msg.weapon || '').slice(0, 40)
      }, ws);
      return;
    }

    // Clanes: chat y aviso de guerra llegan a todos los jugadores conectados
    if (msg.type === 'clan_chat') {
      // solo llega a los miembros del mismo clan (según la base de datos)
      let allowed = new Set();
      try {
        if (process.env.DATABASE_URL && me.accountId) {
          const r = await pool.query(
            `SELECT u.username FROM clan_members m
             JOIN clan_members m2 ON m2.clan_id = m.clan_id
             JOIN users u ON u.id = m2.user_id
             WHERE m.user_id = $1`, [me.accountId]);
          allowed = new Set(r.rows.map((x) => String(x.username).toLowerCase()));
        }
      } catch (e) { /* sin clan */ }
      if (!allowed.size) return;
      const out = JSON.stringify({ ...msg, from: me.username, user: me.username });
      for (const [w, c] of clients) {
        if (w !== ws && w.readyState === WebSocket.OPEN && allowed.has(String(c.username).toLowerCase())) w.send(out);
      }
      return;
    }
    if (msg.type === 'clan_war_start') {
      const out = JSON.stringify({ ...msg, user: me.username });
      for (const w of clients.keys()) if (w !== ws && w.readyState === WebSocket.OPEN) w.send(out);
      return;
    }
    // Logros públicos: se reenvían a la sala
    if (msg.type === 'achievements') {
      const vr = me.room ? rooms.get(me.room) : null;
      if (vr) broadcastRoom(vr, { type: 'achievements', from: me.username, payload: msg.payload }, ws);
      return;
    }

    // Invitaciones de dúo: el servidor valida amistad y presencia en la misma sala.
    if (msg.type === 'duo_invite') {
      const room = me.room ? rooms.get(me.room) : null;
      if (!me.authenticated || !room || !dbReady) {
        sendTo(ws, { type: 'duo_invite_error', error: 'Debes estar conectado a una sala con tu cuenta para invitar.' });
        return;
      }
      const recipient = findUniqueSocketRecipient(
        Array.from(room.members, (memberWs) => [memberWs, clients.get(memberWs)]),
        { sender: ws, targetUsername: String(msg.to || ''), openState: WebSocket.OPEN }
      );
      if (!recipient) {
        sendTo(ws, { type: 'duo_invite_error', error: 'Ese amigo no está conectado en esta sala.' });
        return;
      }
      const [targetWs, target] = recipient;
      if (!target.authenticated || !Number.isSafeInteger(Number(target.accountId))) {
        sendTo(ws, { type: 'duo_invite_error', error: 'El amigo debe entrar con su cuenta.' });
        return;
      }
      try {
        const friendship = await pool.query(
          `SELECT id FROM friend_requests
           WHERE status = 'aceptada'
             AND ((from_user_id = $1 AND to_user_id = $2)
               OR (from_user_id = $2 AND to_user_id = $1))
           LIMIT 1`,
          [me.accountId, target.accountId]
        );
        if (!friendship.rows.length) {
          sendTo(ws, { type: 'duo_invite_error', error: 'Solo puedes invitar a amigos que hayan aceptado tu solicitud.' });
          return;
        }
        if (clients.get(ws) !== me || clients.get(targetWs) !== target ||
            ws.readyState !== WebSocket.OPEN || targetWs.readyState !== WebSocket.OPEN ||
            me.room !== target.room) return;
        sendTo(targetWs, {
          type: 'duo_invite',
          from: me.username,
          to: target.username,
          accepted: !!msg.accepted
        });
      } catch (_) {
        sendTo(ws, { type: 'duo_invite_error', error: 'No se pudo validar la amistad. Inténtalo de nuevo.' });
      }
      return;
    }

    // Chat de voz (WebRTC): solo se reenvía la señalización entre jugadores de la MISMA sala
    if (msg.type === 'rtc_signal') {
      const vroom = me.room ? rooms.get(me.room) : null;
      if (!vroom) return;
      if (JSON.stringify(msg.data || {}).length > 8000) return;
      const recipient = findUniqueSocketRecipient(
        Array.from(vroom.members, (w) => [w, clients.get(w)]),
        {
          sender: ws,
          targetId: String(msg.toId || ''),
          targetUsername: String(msg.to || ''),
          openState: WebSocket.OPEN
        }
      );
      if (!recipient) return;
      const [targetWs] = recipient;
      sendTo(targetWs, { type: 'rtc_signal', from: me.username, fromId: me.id, data: msg.data });
      return;
    }

    // Regalos de inventario: solo el destinatario de esta misma sala los recibe.
    if (msg.type === 'ammo_gift' || msg.type === 'heal_gift') {
      const targetId = typeof msg.targetId === 'string' ? msg.targetId.slice(0, 80) : '';
      const targetWs = Array.from(room.members).find((memberWs) => {
        const member = clients.get(memberWs);
        return member && member.id === targetId && !member.disconnectedAt;
      });
      if (!targetWs || targetWs === ws) return;
      if (msg.type === 'ammo_gift') {
        const ammoType = ['ammo_pistol', 'ammo_rifle'].includes(msg.ammoType) ? msg.ammoType : null;
        const qty = Number(msg.qty);
        const allowedQty = ammoType === 'ammo_pistol' ? 8 : ammoType === 'ammo_rifle' ? 15 : 0;
        if (!ammoType || qty !== allowedQty) return;
        sendTo(targetWs, { type: 'ammo_gift', id: me.id, from: me.username, ammoType, qty });
      } else {
        const hp = Number(msg.hp);
        if (hp !== 30 && hp !== 65) return;
        sendTo(targetWs, { type: 'heal_gift', id: me.id, from: me.username, hp });
      }
      return;
    }

    // Avisos visuales y tácticos: se reenvían al resto de la sala.
    if (['beacon_flare','radar_ping','tactical_ping','team_emote','vehicle_horn','zombie_eliminated'].includes(msg.type)) {
      broadcastRoom(room, { ...msg, id: me.id, username: me.username }, ws);
      return;
    }

    // Revivir compañeros caídos
    if (msg.type === 'set_profile') {
      me.avatar = String(msg.avatar || '').slice(0, 16);
      return;
    }
    if (msg.type === 'revive_downed' || msg.type === 'revive_up') {
      broadcastRoom(room, { type: msg.type, id: me.id, username: me.username, x: Number(msg.x) || 0, z: Number(msg.z) || 0 }, ws);
      return;
    }
    if (msg.type === 'revive_do') {
      const target = roomMembers(room).find((p) => p.username === String(msg.target || ''));
      if (!target) return;
      for (const w of room.members) {
        if (clients.get(w) === target) sendTo(w, { type: 'revive_do', by: me.username });
      }
      broadcastRoom(room, { type: 'revive_up', id: target.id, username: target.username }, ws);
      return;
    }

    if (msg.type === 'chat') {
      const text = String(msg.text || '').trim().slice(0, 120);
      if (!text) return;
      broadcastRoom(room, { type: 'chat_msg', id: me.id, username: me.username, avatar: me.avatar, text });
      return;
    }
  });

  ws.on('close', () => {
    const disconnected = clients.get(ws);
    stopSpectating(ws, 'close', false);
    if (disconnected && disconnected.authenticated && disconnected.room) {
      const room = rooms.get(disconnected.room);
      if (room && room.members.has(ws)) {
        disconnected.disconnectedAt = Date.now();
        room.watchers.delete(ws);
        disconnected.reconnectTimer = setTimeout(() => {
          if (clients.get(ws) !== disconnected || !disconnected.disconnectedAt) return;
          leaveRoom(ws);
          clients.delete(ws);
        }, RECONNECT_GRACE_MS);
        disconnected.reconnectTimer.unref?.();
        room.host = electRoomHost(room, clients, room.host);
        room.revision = (Number(room.revision) || 0) + 1;
        broadcastRoom(room, { type: 'player_disconnected', id: disconnected.id, username: disconnected.username, reconnectWindowMs: RECONNECT_GRACE_MS });
        broadcastRoomUpdate(room);
        return;
      }
    }
    leaveRoom(ws);
    clients.delete(ws);
  });
});

server.listen(port, () => {
  console.log(`Servidor Multijugador y API Dead Horizon activo en puerto ${port}`);
});

          THEN (EXCLUDED.save_data->>'playTime')::numeric ELSE 0 END,
        CASE WHEN COALESCE(EXCLUDED.save_data #>> '{stats,distance}', '') ~ '^[0-9]+(\\.[0-9]+)?
      RETURNING user_id
    `, [auth.id, slot, serialized, incomingUpdatedAt]);
    if (r.rowCount === 0) {
      const exists = await pool.query('SELECT 1 FROM users WHERE id = $1', [auth.id]);
      if (!exists.rows.length) return res.status(404).json({ error: 'La cuenta ya no existe.' });
      return res.status(409).json({ error: 'Existe una partida más reciente en la nube. Se conservaron esos datos.' });
    }
    res.json({ success: true, message: 'Partida sincronizada en Neon Cloud.' });
  } catch (err) {
    console.error('Error en /api/saves/cloud-save:', err.message);
    res.status(500).json({ error: 'No se pudo guardar en la nube. Intenta de nuevo.' });
  }
});

// Caché en memoria para búsquedas instantáneas (TTL: 45 segundos)
const userSearchCache = new Map();

// Buscar si una cuenta existe por nombre o ID antes de agregarla (optimizado e indexado)
app.get('/api/users/search', async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.json({ found: false });
  const key = q.toLowerCase();
  const cached = userSearchCache.get(key);
  if (cached && Date.now() < cached.exp) {
    res.setHeader('X-Cache', 'HIT');
    return res.json(cached.data);
  }
  if (!process.env.DATABASE_URL) return res.json({ found: true, user: { nick: q, id: null } });
  try {
    const r = await pool.query(
      'SELECT id, username, player_id, created_at FROM users WHERE lower(username) = $1 OR lower(player_id) = $1 LIMIT 1',
      [key]
    );
    let data;
    if (!r.rows.length) {
      data = { found: false };
    } else {
      const u = r.rows[0];
      data = { found: true, user: { nick: u.username, id: u.player_id || ('CX-' + u.id), createdAt: u.created_at } };
    }
    userSearchCache.set(key, { data, exp: Date.now() + 45000 });
    if (userSearchCache.size > 200) {
      const oldest = userSearchCache.keys().next().value;
      userSearchCache.delete(oldest);
    }
    res.setHeader('X-Cache', 'MISS');
    return res.json(data);
  } catch (err) {
    return res.status(500).json({ error: 'Error al buscar usuario.' });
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
// Sincronización acumulativa de estadísticas por partida.
// El bloqueo de fila hace que dos dispositivos puedan fusionar en paralelo sin pisarse.
app.post('/api/saves/match-ledger', saveRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const userId = Number(auth.id);
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    return res.status(401).json({ error: 'La sesión no identifica una cuenta válida.' });
  }

  let incoming;
  try {
    incoming = normalizeMatchLedger(req.body?.ledger);
  } catch (err) {
    return res.status(400).json({ error: err.message || 'El registro de partidas no es válido.' });
  }

  let client;
  let transactionStarted = false;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    transactionStarted = true;
    const emptyLedger = JSON.stringify({ version: 1, legacy: {}, runs: {} });
    const inserted = await client.query(
      "INSERT INTO cloud_saves (user_id, save_slot, save_data) VALUES ($1, 'stats-ledger', $2::jsonb) ON CONFLICT (user_id, save_slot) DO NOTHING RETURNING user_id",
      [userId, emptyLedger]
    );
    const current = await client.query(
      "SELECT save_data FROM cloud_saves WHERE user_id = $1 AND save_slot = 'stats-ledger' FOR UPDATE",
      [userId]
    );
    if (!current.rows.length) throw new Error('No se pudo bloquear el registro de estadísticas.');
    let currentLedger;
    if (inserted.rowCount === 1) {
      // Migración de lectura única: el agregado anterior se conserva como base,
      // y a partir de aquí solo se suman registros de partidas identificadas.
      const legacy = await client.query(
        "SELECT save_data FROM cloud_saves WHERE user_id = $1 AND save_slot = 'stats' LIMIT 1",
        [userId]
      );
      currentLedger = normalizeMatchLedger({
        version: 1,
        legacy: legacy.rows[0]?.save_data?.stats || {},
        runs: {}
      });
    } else {
      currentLedger = normalizeMatchLedger(current.rows[0].save_data);
    }
    const merged = mergeMatchLedgers(currentLedger, incoming);
    await client.query(
      "UPDATE cloud_saves SET save_data = $2::jsonb, updated_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND save_slot = 'stats-ledger'",
      [userId, JSON.stringify(merged)]
    );
    await client.query('COMMIT');
    transactionStarted = false;
    return res.json({ success: true, ledger: merged });
  } catch (err) {
    if (client && transactionStarted) {
      try { await client.query('ROLLBACK'); } catch (_) { /* conservar el error original */ }
    }
    console.error('Error en /api/saves/match-ledger:', err.message);
    if (err instanceof RangeError) {
      return res.status(413).json({ error: err.message || 'El registro combinado supera el tamaño permitido.' });
    }
    return res.status(500).json({ error: 'No se pudieron fusionar las estadísticas.' });
  } finally {
    client?.release();
  }
});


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

app.get('/api/verified', (req, res) => {
  const nicks = String(process.env.VERIFIED_NICKS || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  res.json({ ids: [], nicks });
});

// Disponibilidad de un nombre ("name") o apodo ("nick") para un jugador
app.get('/api/identity/check', async (req, res) => {
  const field = String(req.query.field || '');
  const value = String(req.query.value || '').trim();
  const id = String(req.query.id || '');
  if (!['name', 'nick'].includes(field) || !value) return res.json({ available: false });
  if (!process.env.DATABASE_URL) return res.json({ available: true });
  try {
    const claim = await pool.query(
      'SELECT player_id FROM identity_claims WHERE field = $1 AND lower(value) = lower($2) LIMIT 1',
      [field, value]
    );
    if (claim.rows.length && claim.rows[0].player_id !== id) return res.json({ available: false });
    if (field === 'nick') {
      const acc = await pool.query('SELECT 1 FROM users WHERE lower(username) = lower($1) LIMIT 1', [value]);
      if (acc.rows.length) return res.json({ available: false });
    }
    res.json({ available: true });
  } catch (err) {
    res.status(500).json({ available: false });
  }
});

// Reclama nombre y apodo usando exclusivamente la identidad vinculada a la sesión.
app.post('/api/identity/claim', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;

  const fields = {};
  for (const field of ['name', 'nick']) {
    const value = String((req.body || {})[field] || '').trim();
    if (value.length > 40) return res.status(400).json({ success: false, error: 'Nombre demasiado largo.' });
    if (value) fields[field] = value;
  }
  if (!Object.keys(fields).length) {
    return res.status(400).json({ success: false, error: 'Falta el nombre o apodo.' });
  }

  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const account = await client.query(
      'SELECT player_id FROM users WHERE id = $1 FOR UPDATE',
      [auth.id]
    );
    const playerId = String(account.rows[0]?.player_id || '').trim();
    if (!playerId || !PLAYER_ID_RE.test(playerId)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, error: 'La cuenta no tiene un ID de jugador vinculado.' });
    }

    for (const [field, value] of Object.entries(fields)) {
      const taken = await client.query(
        'SELECT 1 FROM identity_claims WHERE field = $1 AND lower(value) = lower($2) AND player_id <> $3 LIMIT 1',
        [field, value, playerId]
      );
      if (taken.rows.length) {
        await client.query('ROLLBACK');
        return res.status(409).json({ success: false, error: 'Ese nombre o apodo ya está en uso.' });
      }
    }

    await client.query('DELETE FROM identity_claims WHERE player_id = $1', [playerId]);
    for (const [field, value] of Object.entries(fields)) {
      await client.query(
        'INSERT INTO identity_claims (player_id, field, value) VALUES ($1, $2, $3)',
        [playerId, field, value]
      );
    }
    await client.query('COMMIT');
    return res.json({ success: true });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error('Error en /api/identity/claim:', err.message);
    return res.status(500).json({ success: false });
  } finally {
    if (client) client.release();
  }
});

// ========================================================
// TIENDA (monedas y artículos). Los precios viven SOLO en el servidor.
// ========================================================
const SHOP_PRICES = {
  neon: 200, gold: 350, crimson: 250, toxic: 180, void: 400, ice: 180,
  nv_scope: 350
};
const SHOP_BANNERS = new Set(['default', 'neon', 'gold', 'crimson', 'toxic', 'void', 'ice']);
const DAILY_COINS = 100;

async function shopState(userId) {
  const u = await pool.query('SELECT coins, banner_id, daily_claim FROM users WHERE id = $1', [userId]);
  if (!u.rows.length) return null;
  const owned = await pool.query('SELECT item_id FROM shop_owned WHERE user_id = $1', [userId]);
  const today = new Date().toISOString().slice(0, 10);
  const claimed = u.rows[0].daily_claim ? new Date(u.rows[0].daily_claim).toISOString().slice(0, 10) === today : false;
  return {
    coins: u.rows[0].coins ?? 350,
    banner: u.rows[0].banner_id || 'default',
    owned: owned.rows.map((r) => r.item_id),
    dailyClaimedToday: claimed
  };
}

// Estado de la tienda del jugador (monedas, artículos, banner)
app.get('/api/shop/state', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const st = await shopState(auth.id);
    if (!st) return res.status(404).json({ error: 'Cuenta no encontrada.' });
    res.json(st);
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cargar la tienda.' });
  }
});

// Compra un artículo: el precio lo decide el servidor, no el navegador
app.post('/api/shop/buy', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const itemId = String((req.body || {}).itemId || '');
  const price = SHOP_PRICES[itemId];
  if (price === undefined) return res.status(400).json({ error: 'Ese artículo no está en la tienda.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    // Serializa compras de la misma cuenta para impedir doble cobro por solicitudes simultáneas.
    const account = await client.query('SELECT coins FROM users WHERE id = $1 FOR UPDATE', [auth.id]);
    if (!account.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Cuenta no encontrada.' });
    }
    const owned = await client.query('SELECT 1 FROM shop_owned WHERE user_id = $1 AND item_id = $2', [auth.id, itemId]);
    if (owned.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ya tienes este artículo.' });
    }
    if (Number(account.rows[0].coins) < price) {
      await client.query('ROLLBACK');
      return res.status(402).json({ error: 'No tienes suficientes monedas.' });
    }
    const debit = await client.query(
      'UPDATE users SET coins = coins - $2 WHERE id = $1 RETURNING coins',
      [auth.id, price]
    );
    await client.query('INSERT INTO shop_owned (user_id, item_id) VALUES ($1, $2)', [auth.id, itemId]);
    await client.query('COMMIT');
    return res.json({ success: true, coins: debit.rows[0].coins, itemId });
  } catch (err) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) {}
    }
    return res.status(500).json({ error: 'No se pudo completar la compra.' });
  } finally {
    if (client) client.release();
  }
});

// Equipa un banner que ya es tuyo
app.post('/api/shop/equip', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const bannerId = String((req.body || {}).bannerId || 'default');
  if (!SHOP_BANNERS.has(bannerId)) return res.status(400).json({ error: 'Banner no válido.' });
  try {
    if (bannerId !== 'default') {
      const owned = await pool.query('SELECT 1 FROM shop_owned WHERE user_id = $1 AND item_id = $2', [auth.id, bannerId]);
      if (!owned.rows.length) return res.status(403).json({ error: 'No tienes ese banner.' });
    }
    await pool.query('UPDATE users SET banner_id = $2 WHERE id = $1', [auth.id, bannerId]);
    res.json({ success: true, banner: bannerId });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo equipar el banner.' });
  }
});

// Monedas diarias: una vez por día (fecha del servidor)
app.post('/api/shop/daily-claim', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const r = await pool.query(
      `UPDATE users SET coins = coins + $2, daily_claim = CURRENT_DATE
       WHERE id = $1 AND (daily_claim IS NULL OR daily_claim < CURRENT_DATE)
       RETURNING coins`,
      [auth.id, DAILY_COINS]
    );
    if (!r.rows.length) return res.status(409).json({ error: 'Ya reclamaste las monedas de hoy.' });
    res.json({ success: true, coins: r.rows[0].coins, added: DAILY_COINS });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo reclamar.' });
  }
});

// Solicitud de amistad (el usuario que envía se toma de la sesión; el destinatario es un apodo)
app.post('/api/friends/request', friendRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const to = String((req.body || {}).to || '').trim();
  if (!to) return res.status(400).json({ error: 'Falta el destinatario.' });
  if (to.length > 40) return res.status(400).json({ error: 'Destinatario no válido.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const sender = await client.query('SELECT username FROM users WHERE id = $1 LIMIT 1', [auth.id]);
    if (!sender.rows.length) {
      await client.query('ROLLBACK');
      return res.status(401).json({ error: 'La cuenta ya no está disponible.' });
    }
    const requesterName = String(sender.rows[0].username || '').trim();
    if (!requesterName) {
      await client.query('ROLLBACK');
      return res.status(401).json({ error: 'La cuenta no tiene un nombre válido.' });
    }
    const recipient = await client.query(
      'SELECT id, username FROM users WHERE lower(username) = lower($1) ORDER BY id LIMIT 2',
      [to]
    );
    if (!recipient.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'No existe ese jugador.' });
    }
    if (recipient.rows.length !== 1) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ese apodo no identifica una cuenta única.' });
    }
    const target = recipient.rows[0];
    if (Number(target.id) === Number(auth.id)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'No puedes agregarte a ti mismo.' });
    }
    // Serializa solicitudes entre el mismo par de cuentas para evitar duplicados simultáneos.
    const firstId = Math.min(Number(auth.id), Number(target.id));
    const secondId = Math.max(Number(auth.id), Number(target.id));
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [firstId, secondId]);
    const existing = await client.query(
      `SELECT status, from_name, to_name FROM friend_requests
       WHERE (from_user_id = $1 AND to_user_id = $2)
          OR (from_user_id = $2 AND to_user_id = $1)
       ORDER BY created_at DESC LIMIT 1`,
      [auth.id, target.id]
    );
    if (existing.rows.length) {
      const row = existing.rows[0];
      if (row.status === 'aceptada') {
        await client.query('COMMIT');
        return res.json({ success: true, status: 'aceptada' });
      }
      if (row.status === 'enviada') {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: row.from_name.toLowerCase() === String(requesterName).toLowerCase()
          ? 'Ya enviaste una solicitud a ese jugador.'
          : 'Ese jugador ya te envió una solicitud.' });
      }
    }
    await client.query(
      'INSERT INTO friend_requests (from_user_id, to_user_id, from_name, to_name, status) VALUES ($1, $2, $3, $4, \'enviada\')',
      [auth.id, target.id, requesterName, target.username]
    );
    await client.query('COMMIT');
    return res.json({ success: true, status: 'enviada' });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    return res.status(500).json({ error: 'No se pudo enviar la solicitud.' });
  } finally {
    if (client) client.release();
  }
});

// ========================================================
// CLANES (tabla real). Un jugador solo puede estar en un clan.
// ========================================================
const CLAN_KEYS_OK = /^[A-Za-z0-9_ -]{3,40}$/;
const CLAN_TAG_OK = /^[A-Za-z0-9]{2,6}$/;

app.get('/api/clans', async (req, res) => {
  if (!requireDB(res)) return;
  try {
    const r = await pool.query(`
      SELECT c.id, c.name, c.tag, c.level, c.max_members AS max, c.buff, c.description AS desc,
             (SELECT COUNT(*) FROM clan_members m WHERE m.clan_id = c.id)::int AS count,
             COALESCE((SELECT array_agg(u.username ORDER BY u.username) FROM clan_members m JOIN users u ON u.id = m.user_id WHERE m.clan_id = c.id), '{}') AS members
      FROM clans c ORDER BY c.created_at`);
    res.json({ clans: r.rows });
  } catch (err) {
    res.status(500).json({ error: 'No se pudieron cargar los clanes.' });
  }
});

app.post('/api/clans', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const b = req.body || {};
  const name = String(b.name || '').trim();
  const tag = String(b.tag || '').trim().toUpperCase();
  const desc = String(b.desc || '').trim().slice(0, 160);
  if (!CLAN_KEYS_OK.test(name)) return res.status(400).json({ error: 'El nombre del clan debe tener de 3 a 40 caracteres.' });
  if (!CLAN_TAG_OK.test(tag)) return res.status(400).json({ error: 'La etiqueta debe tener de 2 a 6 letras o números.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const inClan = await client.query('SELECT 1 FROM clan_members WHERE user_id = $1', [auth.id]);
    if (inClan.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ya perteneces a un clan. Sal de él primero.' });
    }
    const c = await client.query(
      'INSERT INTO clans (name, tag, leader_id, description) VALUES ($1, $2, $3, $4) RETURNING id',
      [name, tag, auth.id, desc]
    );
    await client.query('INSERT INTO clan_members (user_id, clan_id) VALUES ($1, $2)', [auth.id, c.rows[0].id]);
    await client.query('COMMIT');
    return res.status(201).json({ success: true, id: c.rows[0].id });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    return res.status(err.code === '23505' ? 409 : 500).json({ error: err.code === '23505' ? 'Ese nombre, etiqueta o membresía ya existe.' : 'No se pudo crear el clan.' });
  } finally {
    if (client) client.release();
  }
});

app.post('/api/clans/join', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const clanId = Number((req.body || {}).clanId);
  if (!Number.isSafeInteger(clanId) || clanId <= 0) return res.status(400).json({ error: 'Clan no válido.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    // Bloquear la fila del clan serializa las entradas y evita superar max_members.
    const clan = await client.query('SELECT id, max_members FROM clans WHERE id = $1 FOR UPDATE', [clanId]);
    if (!clan.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'El clan no existe.' });
    }
    const inClan = await client.query('SELECT 1 FROM clan_members WHERE user_id = $1', [auth.id]);
    if (inClan.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ya perteneces a un clan.' });
    }
    const count = await client.query('SELECT COUNT(*)::int AS total FROM clan_members WHERE clan_id = $1', [clanId]);
    if (count.rows[0].total >= clan.rows[0].max_members) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'El clan está lleno.' });
    }
    await client.query('INSERT INTO clan_members (user_id, clan_id) VALUES ($1, $2)', [auth.id, clanId]);
    await client.query('COMMIT');
    return res.json({ success: true, clanId });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    return res.status(err.code === '23505' ? 409 : 500).json({ error: err.code === '23505' ? 'Ya perteneces a un clan.' : 'No se pudo unir al clan.' });
  } finally {
    if (client) client.release();
  }
});

app.post('/api/clans/leave', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const r = await client.query('DELETE FROM clan_members WHERE user_id = $1 RETURNING clan_id', [auth.id]);
    if (!r.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'No perteneces a ningún clan.' });
    }
    // La limpieza ocurre dentro de la misma transacción que la salida.
    await client.query(
      'DELETE FROM clans c WHERE c.id = $1 AND NOT EXISTS (SELECT 1 FROM clan_members m WHERE m.clan_id = c.id)',
      [r.rows[0].clan_id]
    );
    await client.query('COMMIT');
    return res.json({ success: true });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    return res.status(500).json({ error: 'No se pudo salir del clan.' });
  } finally {
    if (client) client.release();
  }
});

app.get('/api/clans/mine', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const r = await pool.query('SELECT c.id, c.name, c.tag, c.level, c.buff, c.description AS desc FROM clan_members m JOIN clans c ON c.id = m.clan_id WHERE m.user_id = $1', [auth.id]);
    res.json({ clan: r.rows[0] || null });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cargar tu clan.' });
  }
});

// ========================================================
// AMIGOS: listar y responder solicitudes
// ========================================================
app.get('/api/friends', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const r = await pool.query(
      `SELECT COALESCE(sender.username, fr.from_name) AS from_name,
              COALESCE(recipient.username, fr.to_name) AS to_name,
              COALESCE(sender.player_id, '') AS from_id,
              COALESCE(recipient.player_id, '') AS to_id,
              fr.status
       FROM friend_requests fr
       LEFT JOIN users sender ON sender.id = fr.from_user_id
       LEFT JOIN users recipient ON recipient.id = fr.to_user_id
       WHERE fr.from_user_id = $1 OR fr.to_user_id = $1
       ORDER BY fr.created_at DESC LIMIT 200`, [auth.id]);
    res.json({ friends: r.rows });
  } catch (err) {
    res.status(500).json({ error: 'No se pudieron cargar los amigos.' });
  }
});

// Eliminar una amistad o solicitud: siempre se resuelve por IDs de cuenta, nunca por nombre ambiguo.
app.post('/api/friends/remove', friendRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const name = String((req.body || {}).name || '').trim();
  if (!name || name.length > 40) return res.status(400).json({ error: 'Jugador no válido.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const target = await client.query(
      'SELECT id FROM users WHERE lower(username) = lower($1) ORDER BY id LIMIT 2',
      [name]
    );
    if (target.rows.length !== 1) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'No se encontró una cuenta única para ese jugador.' });
    }
    const targetId = Number(target.rows[0].id);
    if (!Number.isSafeInteger(targetId) || targetId <= 0 || targetId === Number(auth.id)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'No puedes eliminar esa relación.' });
    }
    const removed = await removeFriendRelation(client, auth.id, targetId);
    await client.query('COMMIT');
    res.json({ success: true, removed: removed.rowCount || 0 });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    res.status(500).json({ error: 'No se pudo eliminar la amistad.' });
  } finally {
    if (client) client.release();
  }
});

app.post('/api/friends/respond', friendRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const from = String((req.body || {}).from || '');
  const accept = !!(req.body || {}).accept;
  try {
    const sender = await pool.query(
      'SELECT id FROM users WHERE lower(username) = lower($1) ORDER BY id LIMIT 2',
      [from]
    );
    if (sender.rows.length !== 1) {
      return res.status(404).json({ error: 'No hay una cuenta única para esa solicitud.' });
    }
    const r = await pool.query(
      `UPDATE friend_requests SET status = $3
       WHERE from_user_id = $1 AND to_user_id = $2 AND status = 'enviada' RETURNING id`,
      [sender.rows[0].id, auth.id, accept ? 'aceptada' : 'rechazada']);
    if (!r.rows.length) return res.status(404).json({ error: 'No hay solicitud pendiente de ese jugador.' });
    res.json({ success: true, status: accept ? 'aceptada' : 'rechazada' });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo responder.' });
  }
});

// ========================================================
// CORREO: 💰 Bolsa de Oro por correos (solo cuentas verificadas)
// ========================================================
app.get('/api/mail', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const u = await pool.query('SELECT gold, verified FROM users WHERE id = $1', [auth.id]);
    if (!u.rows.length) return res.status(404).json({ error: 'Cuenta no encontrada.' });
    const m = await pool.query(
      'SELECT id, subject, gold, claimed FROM mails WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50',
      [auth.id]
    );
    res.json({ gold: u.rows[0].gold | 0, verified: !!u.rows[0].verified, mails: m.rows });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cargar el correo.' });
  }
});

app.post('/api/mail/claim', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const id = Number((req.body || {}).id);
  if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Correo no válido.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    // Reclamo y abono forman una sola operación: nunca marcar como cobrado sin entregar el oro.
    const m = await client.query(
      'UPDATE mails SET claimed = true WHERE id = $1 AND user_id = $2 AND claimed = false RETURNING gold',
      [id, auth.id]
    );
    if (!m.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ese correo ya fue reclamado o no existe.' });
    }
    const added = Number(m.rows[0].gold) || 0;
    const u = await client.query('UPDATE users SET gold = gold + $1 WHERE id = $2 RETURNING gold', [added, auth.id]);
    if (!u.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Cuenta no encontrada.' });
    }
    await client.query('COMMIT');
    return res.json({ success: true, added, gold: u.rows[0].gold });
  } catch (err) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) {}
    }
    return res.status(500).json({ error: 'No se pudo reclamar.' });
  } finally {
    if (client) client.release();
  }
});

// ========================================================
// DATOS DEL JUGADOR (logros y progreso del navegador, solo claves permitidas)
// ========================================================
const USER_DATA_KEYS = new Set(['cloneXit.achv95.v1', 'cloneXit.friends.v1', 'cloneXit.skills.v1', 'cloneXit.profileExtra.v1', 'cloneXit.stash.v1']);

app.get('/api/data/:key', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const key = String(req.params.key || '');
  if (!USER_DATA_KEYS.has(key)) return res.status(400).json({ error: 'Clave no permitida.' });
  try {
    const r = await pool.query('SELECT value, updated_at FROM user_data WHERE user_id = $1 AND data_key = $2', [auth.id, key]);
    res.json({ value: r.rows[0] ? r.rows[0].value : null, updatedAt: r.rows[0] ? r.rows[0].updated_at : null });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cargar.' });
  }
});

app.put('/api/data/:key', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const key = String(req.params.key || '');
  if (!USER_DATA_KEYS.has(key)) return res.status(400).json({ error: 'Clave no permitida.' });
  const value = (req.body || {}).value;
  if (value === undefined) return res.status(400).json({ error: 'Falta el valor.' });
  if (JSON.stringify(value).length > 200000) return res.status(413).json({ error: 'Datos demasiado grandes.' });
  try {
    await pool.query(
      `INSERT INTO user_data (user_id, data_key, value, updated_at) VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
       ON CONFLICT (user_id, data_key) DO UPDATE SET value = EXCLUDED.value, updated_at = CURRENT_TIMESTAMP`,
      [auth.id, key, JSON.stringify(value)]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo guardar.' });
  }
});

app.get('/api/health', (req, res) => {
  const ready = dbReady && !!process.env.DATABASE_URL;
  res.status(ready ? 200 : 503).json({
    status: ready ? 'online' : 'degraded',
    database: ready ? 'ready' : 'unavailable',
    reason: ready ? null : (dbInitError || 'db_not_configured'),
    game: 'Dead Horizon Multiplayer Server',
    time: new Date()
  });
});

// ========================================================
// 5. MULTIJUGADOR POR SALAS (WEBSOCKETS)
//    Cada jugador entra a una sala-mundo. Movimiento, disparos y chat
//    solo llegan a los jugadores de esa sala.
// ========================================================
const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });
const clients = new Map();   // ws -> { id, username, room }
const rooms = new Map();     // code -> { code, host, members: Set<ws>, spectators: Set<ws>, watchers: Set<ws>, started, createdAt }
const MAX_SPECTATORS = 10;
const MAX_ROOM = 8;
const RECONNECT_GRACE_MS = 45_000;
const globalHistory = []; // últimos 50 mensajes del chat global

function roomCode() {
  const chars = PLAYER_ID_ALPHABET;
  let c;
  do {
    c = 'CX-' + Array.from(crypto.randomBytes(4), (x) => chars[x % chars.length]).join('');
  } while (rooms.has(c));
  return c;
}

function sendTo(ws, data) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
}

function roomMembers(room, exclude = null) {
  return Array.from(room.members).filter((w) => w !== exclude).map((w) => clients.get(w)).filter(Boolean);
}

function broadcastRoom(room, data, exclude = null) {
  const payload = JSON.stringify(data);
  for (const w of room.members) {
    if (w !== exclude && w.readyState === WebSocket.OPEN) w.send(payload);
  }
}

function broadcastRoomUpdate(room) {
  const members = roomMembers(room);
  const names = members.map((p) => p.username);
  const hostMe = members.find((p) => p.id === room.host && !p.disconnectedAt);
  broadcastRoom(room, {
    type: 'room_update', code: room.code,
    host: hostMe ? hostMe.username : '',
    hostId: hostMe ? hostMe.id : null,
    players: names,
    state: buildRoomSnapshot(room, clients)
  });
}

function leaveRoom(ws) {
  const me = clients.get(ws);
  if (!me || !me.room) return;
  const room = rooms.get(me.room);
  me.room = null;
  if (!room) return;
  room.members.delete(ws);
  room.spectators.delete(ws);
  room.watchers.delete(ws);
  if (room.members.size === 0) {
    for (const w of Array.from(room.spectators)) {
      const c = clients.get(w);
      if (c) c.spectating = null;
      sendTo(w, { type: 'spectate_ended', reason: 'room_closed' });
    }
    room.spectators.clear();
    rooms.delete(room.code);
  } else {
    room.revision = (Number(room.revision) || 0) + 1;
    updateZombieStream(room);
    room.host = electRoomHost(room, clients, room.host);
    broadcastRoom(room, { type: 'player_left', id: me.id });
    sendSpectators(room, { type: 'player_left', id: me.id });
    broadcastRoomUpdate(room);
  }
}

function roomPlayers(room) {
  return roomMembers(room).map((p) => ({
    id: p.id, username: p.username,
    x: Number.isFinite(p.x) ? p.x : 0,
    y: Number.isFinite(p.y) ? p.y : 0,
    z: Number.isFinite(p.z) ? p.z : 16,
    yaw: Number.isFinite(p.yaw) ? p.yaw : 0,
    action: 'idle',
    health: typeof p.health === 'number' ? p.health : 100,
    connected: !p.disconnectedAt
  }));
}

// ---------- modo espectador ----------
// spectators: cuentas que ven la partida desde fuera (no cuentan como jugadores).
// watchers: quienes necesitan ver los infectados del otro jugador (espectadores y jugadores caídos).
function sendSpectators(room, data) {
  if (!room || !room.spectators || room.spectators.size === 0) return;
  const payload = JSON.stringify(data);
  for (const w of room.spectators) if (w.readyState === WebSocket.OPEN) w.send(payload);
}

function updateZombieStream(room) {
  const on = room.watchers.size > 0;
  if (room._stream === on) return;
  room._stream = on;
  broadcastRoom(room, { type: 'spec_stream', on });
}

function stopSpectating(ws, reason = 'stop', notify = true) {
  const me = clients.get(ws);
  if (!me || !me.spectating) return;
  const room = rooms.get(me.spectating);
  me.spectating = null;
  if (room) {
    room.spectators.delete(ws);
    room.watchers.delete(ws);
    updateZombieStream(room);
  }
  if (notify) sendTo(ws, { type: 'spectate_ended', reason });
}

function joinRoom(ws, room) {
  const me = clients.get(ws);
  if (!me || !room || rooms.get(room.code) !== room) return false;
  // Repetir la entrada a la misma sala no debe borrar la sala si el jugador era el último miembro.
  if (me.room === room.code && room.members.has(ws)) {
    const players = roomPlayers(room);
    const hostMe = roomMembers(room).find((p) => p.id === room.host);
    const snapshot = buildRoomSnapshot(room, clients);
    sendTo(ws, { type: 'room_joined', code: room.code, host: hostMe ? hostMe.username : me.username, hostId: room.host, players: players.map((p) => p.username), selfId: me.id, state: snapshot });
    sendTo(ws, { type: 'init', selfId: me.id, players: players.filter((p) => p.id !== me.id), room: snapshot });
    return true;
  }
  leaveRoom(ws);
  // Si la salida anterior cerró esta misma sala, nunca insertar en una referencia huérfana.
  if (rooms.get(room.code) !== room) return false;
  room.members.add(ws);
  me.room = room.code;
  me.roomJoinedAt = Date.now();
  me.disconnectedAt = null;
  if (!Number.isSafeInteger(room.revision)) room.revision = 0;
  room.revision += 1;
  const players = roomPlayers(room);
  const hostMe = roomMembers(room).find((p) => p.id === room.host);
  const snapshot = buildRoomSnapshot(room, clients);
  sendTo(ws, { type: 'room_joined', code: room.code, host: hostMe ? hostMe.username : me.username, hostId: room.host, players: players.map((p) => p.username), selfId: me.id, state: snapshot });
  sendTo(ws, { type: 'init', selfId: me.id, players: players.filter((p) => p.id !== me.id), room: snapshot });
  const joinedPayload = { type: 'player_joined', player: {
    id: me.id, username: me.username,
    x: Number.isFinite(me.x) ? me.x : 0,
    y: Number.isFinite(me.y) ? me.y : 0,
    z: Number.isFinite(me.z) ? me.z : 16,
    yaw: Number.isFinite(me.yaw) ? me.yaw : 0,
    action: 'idle',
    health: Number.isFinite(me.health) ? Math.max(0, Math.min(100, me.health)) : 100,
    seq: Number.isSafeInteger(me.stateSeq) ? me.stateSeq : 0,
    connected: true
  } };
  broadcastRoom(room, joinedPayload, ws);
  sendSpectators(room, joinedPayload);
  if (room.watchers.size > 0) sendTo(ws, { type: 'spec_stream', on: true });
  broadcastRoomUpdate(room);
  return true;
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  const id = 'p_' + crypto.randomBytes(4).toString('hex');
  clients.set(ws, { id, username: 'Superviviente', room: null, friends: new Set(), x: 0, y: 0, z: 16, yaw: 0 });
  sendTo(ws, { type: 'init', selfId: id, players: [] });

  ws.on('message', async (message) => {
    let msg;
    try { msg = JSON.parse(message); } catch (e) { return; }
    const me = clients.get(ws);
    if (!me) return;
    if (!me.joined && msg.type !== 'join' && msg.type !== 'ping') return;

    if (msg.type === 'join') {
      // Una conexión solo puede fijar su identidad una vez.
      if (me.joined) return;
      const suppliedToken = String(msg.token || '').trim();
      if (suppliedToken) {
        try {
          if (!dbReady) throw new Error('Database unavailable');
          const identity = await resolveSocketIdentity(suppliedToken, {
            verify: (token) => jwt.verify(token, JWT_SECRET),
            findUser: async (accountId) => {
              const result = await pool.query(
                'SELECT id, username FROM users WHERE id = $1 LIMIT 1',
                [accountId]
              );
              return result.rows[0] || null;
            }
          });
          if (clients.get(ws) !== me || ws.readyState !== WebSocket.OPEN) return;
          me.accountId = identity.accountId;
          me.username = identity.username;
          me.authenticated = true;
        } catch (e) {
          sendTo(ws, { type: 'auth_error', error: 'Sesión no válida. Vuelve a iniciar sesión.' });
          ws.close(4001, 'Invalid authentication');
          return;
        }
      } else {
        // Los invitados no pueden elegir el nombre de una cuenta existente.
        me.username = 'Invitado_' + me.id.slice(-6);
        me.authenticated = false;
      }
      me.joined = true;
      me.avatar = String(msg.avatar || me.avatar || '').slice(0, 16);
      const resumed = me.authenticated
        ? rebindDisconnectedSession({ socket: ws, client: me, clients, rooms, now: Date.now() })
        : null;
      sendTo(ws, { type: 'global_history', messages: globalHistory });
      if (resumed && resumed.room) {
        const room = resumed.room;
        const snapshot = buildRoomSnapshot(room, clients);
        const players = roomPlayers(room);
        const hostMe = roomMembers(room).find((p) => p.id === room.host && !p.disconnectedAt);
        sendTo(ws, { type: 'room_joined', code: room.code, host: hostMe ? hostMe.username : '', hostId: room.host, players: players.map((p) => p.username), selfId: me.id, resumed: true, state: snapshot });
        sendTo(ws, { type: 'init', selfId: me.id, players: players.filter((p) => p.id !== me.id), room: snapshot });
        broadcastRoom(room, { type: 'player_reconnected', id: me.id, username: me.username, state: snapshot }, ws);
        broadcastRoomUpdate(room);
      }
      return;
    }

    // ---------- chat global ----------
    if (msg.type === 'global_chat') {
      const text = String(msg.text || '').trim().slice(0, 200);
      if (!text) return;
      const entry = { username: me.username, avatar: me.avatar, text, ts: Date.now() };
      globalHistory.push(entry);
      if (globalHistory.length > 50) globalHistory.shift();
      const payload = JSON.stringify({ type: 'global_chat', ...entry });
      for (const w of clients.keys()) {
        if (w.readyState === WebSocket.OPEN) w.send(payload);
      }
      return;
    }

    // ---------- mensajes privados (guardados; notifican si está conectado) ----------
    if (msg.type === 'dm') {
      if (!me.authenticated || !Number.isSafeInteger(Number(me.accountId))) {
        return sendTo(ws, { type: 'dm_error', error: 'Inicia sesión para enviar mensajes privados.' });
      }
      const to = String(msg.to || '').trim().slice(0, 40);
      const text = String(msg.text || '').trim().slice(0, 300);
      if (!to || !text) return;
      let recipient;
      try {
        const lookup = await pool.query(
          'SELECT id, username FROM users WHERE lower(username) = lower($1) LIMIT 2',
          [to]
        );
        if (lookup.rows.length !== 1) {
          return sendTo(ws, { type: 'dm_error', error: lookup.rows.length ? 'El nombre del destinatario no es único.' : 'No existe ese jugador.' });
        }
        recipient = lookup.rows[0];
        if (Number(recipient.id) === Number(me.accountId)) {
          return sendTo(ws, { type: 'dm_error', error: 'No puedes escribirte a ti mismo.' });
        }
        await pool.query(
          'INSERT INTO direct_messages (from_user_id, to_user_id, from_name, to_name, text) VALUES ($1, $2, $3, $4, $5)',
          [me.accountId, recipient.id, me.username, recipient.username, text]
        );
      } catch (err) {
        return sendTo(ws, { type: 'dm_error', error: 'No se pudo guardar el mensaje.' });
      }
      const entry = { type: 'dm', from: me.username, avatar: me.avatar, to: recipient.username, text, ts: Date.now() };
      let delivered = false;
      for (const [w, c] of clients) {
        if (Number(c.accountId) === Number(recipient.id) && c.authenticated && w.readyState === WebSocket.OPEN) {
          w.send(JSON.stringify(entry));
          delivered = true;
        }
      }
      sendTo(ws, { ...entry, delivered });
      return;
    }

    if (msg.type === 'dm_history') {
      const other = String(msg.with || '').trim().slice(0, 40);
      if (!me.authenticated || !other || !process.env.DATABASE_URL) {
        return sendTo(ws, { type: 'dm_history', with: other, messages: [] });
      }
      try {
        const lookup = await pool.query(
          'SELECT id, username FROM users WHERE lower(username) = lower($1) LIMIT 2',
          [other]
        );
        if (lookup.rows.length !== 1) {
          return sendTo(ws, { type: 'dm_error', error: 'No se encontró una cuenta única para esa conversación.' });
        }
        const otherId = Number(lookup.rows[0].id);
        const r = await pool.query(
          `SELECT from_name, to_name, text, created_at FROM direct_messages
           WHERE (from_user_id = $1 AND to_user_id = $2)
              OR (from_user_id = $2 AND to_user_id = $1)
           ORDER BY created_at DESC LIMIT 50`,
          [me.accountId, otherId]
        );
        sendTo(ws, { type: 'dm_history', with: other, messages: r.rows.reverse().map((x) => ({
          from: x.from_name, to: x.to_name, text: x.text, ts: new Date(x.created_at).getTime()
        })) });
      } catch (err) {
        sendTo(ws, { type: 'dm_error', error: 'No se pudo cargar la conversación.' });
      }
      return;
    }

    if (msg.type === 'room_list') {
      const list = Array.from(rooms.values())
        .filter((r) => r.members.size > 0)
        .map((r) => ({ code: r.code, count: r.members.size, names: roomMembers(r).map((p) => p.username).slice(0, 8) }));
      sendTo(ws, { type: 'room_list', rooms: list });
      return;
    }

    if (msg.type === 'room_create') {
      const room = { code: roomCode(), host: me.id, members: new Set(), spectators: new Set(), watchers: new Set(), started: false, revision: 1, zombies: [], zombieSeq: 0, zombieUpdatedAt: 0, createdAt: Date.now() };
      rooms.set(room.code, room);
      joinRoom(ws, room);
      return;
    }

    if (msg.type === 'room_join') {
      const code = String(msg.code || '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) return sendTo(ws, { type: 'room_error', error: 'Esa sala no existe o ya se cerró.' });
      const admission = checkRoomAdmission(
        Array.from(room.members, (memberWs) => [memberWs, clients.get(memberWs)]),
        { socket: ws, accountId: me.accountId, authenticated: me.authenticated },
        MAX_ROOM
      );
      if (admission.reason === 'duplicate_account') {
        return sendTo(ws, { type: 'room_error', error: 'Esta cuenta ya tiene una sesión dentro de esa sala.' });
      }
      if (admission.reason === 'full') return sendTo(ws, { type: 'room_error', error: 'La sala está llena.' });
      if (!joinRoom(ws, room)) return sendTo(ws, { type: 'room_error', error: 'La sala cambió mientras intentabas entrar. Actualiza la lista.' });
      return;
    }

    if (msg.type === 'room_leave') {
      leaveRoom(ws);
      sendTo(ws, { type: 'room_left' });
      return;
    }

    // ---------- ver la partida de un amigo en vivo ----------
    // Lista de amigos del jugador (solo nombres): sirve para decidir quién puede verle la partida
    if (msg.type === 'set_friends') {
      const names = Array.isArray(msg.names) ? msg.names : [];
      me.friends = new Set(names.slice(0, 300).map((n) => String(n || '').trim().toLowerCase()).filter(Boolean));
      return;
    }

    if (msg.type === 'spectate_friend') {
      const wanted = String(msg.target || '').trim().toLowerCase();
      if (!wanted) return;
      if (!me.authenticated || !Number.isSafeInteger(Number(me.accountId))) {
        return sendTo(ws, { type: 'spectate_error', error: 'Inicia sesión para usar el modo espectador.' });
      }
      if (wanted === me.username.toLowerCase()) return sendTo(ws, { type: 'spectate_error', error: 'No puedes verte a ti mismo.' });
      const matches = [];
      for (const [w, c] of clients) {
        if (w !== ws && c.username.toLowerCase() === wanted && c.room && c.authenticated) matches.push([w, c]);
      }
      if (matches.length !== 1) {
        return sendTo(ws, { type: 'spectate_error', error: matches.length ? 'Hay varias cuentas con ese nombre; no se puede identificar al jugador.' : 'Ese jugador no está en una partida ahora.' });
      }
      const [targetWs, target] = matches[0];
      const troom = rooms.get(target.room);
      if (!troom) return sendTo(ws, { type: 'spectate_error', error: 'Ese jugador no está en una partida ahora.' });
      // La autorización se consulta en la base de datos; no se confía en la lista enviada por el navegador.
      try {
        const friendship = await pool.query(
          `SELECT 1 FROM friend_requests
           WHERE status = 'aceptada'
             AND ((from_user_id = $1 AND to_user_id = $2)
               OR (from_user_id = $2 AND to_user_id = $1))
           LIMIT 1`,
          [target.accountId, me.accountId]
        );
        if (!friendship.rows.length) {
          return sendTo(ws, { type: 'spectate_error', error: 'Solo puedes ver partidas de jugadores que sean tus amigos.' });
        }
        // Revalidar ambos sockets después del await para no adjuntar conexiones cerradas o movidas.
        if (clients.get(ws) !== me || ws.readyState !== WebSocket.OPEN ||
            clients.get(targetWs) !== target || target.room !== troom.code ||
            rooms.get(troom.code) !== troom) return;
      } catch (err) {
        return sendTo(ws, { type: 'spectate_error', error: 'No se pudo verificar la amistad.' });
      }
      if (!troom.started) return sendTo(ws, { type: 'spectate_error', error: 'Su partida todavía no empezó.' });
      if (troom.spectators.size >= MAX_SPECTATORS) return sendTo(ws, { type: 'spectate_error', error: 'Ya hay demasiados espectadores en esa partida.' });
      stopSpectating(ws, 'switch', false);
      leaveRoom(ws);
      troom.spectators.add(ws);
      troom.watchers.add(ws);
      me.spectating = troom.code;
      sendTo(ws, { type: 'spectate_started', code: troom.code, target: target.username, targetId: target.id, players: roomPlayers(troom) });
      sendTo(targetWs, { type: 'spectated_by', username: me.username });
      updateZombieStream(troom);
      return;
    }

    if (msg.type === 'spectate_stop') {
      stopSpectating(ws, 'stop');
      return;
    }

    const room = me.room ? rooms.get(me.room) : null;
    if (!room) return; // sin sala no hay sincronización

    // Solo el anfitrión puede publicar el estado autoritativo de infectados.
    // El servidor valida y conserva la última instantánea para entradas y reconexiones.
    if (msg.type === 'zombie_state') {
      const accepted = acceptHostZombieSnapshot(room, me.id, msg.z, Date.now());
      if (!accepted) return;
      broadcastRoom(room, {
        type: 'zombie_state', hostId: me.id, seq: accepted.seq, z: accepted.zombies
      }, ws);
      return;
    }

    // Un jugador caído pide ver los infectados del compañero al que observa
    if (msg.type === 'spec_watch') {
      if (msg.on) room.watchers.add(ws); else room.watchers.delete(ws);
      updateZombieStream(room);
      return;
    }

    // Instantánea de infectados cercanos (solo se reenvía a quien la pidió)
    if (msg.type === 'spec_zombies') {
      if (!room.watchers.size || !Array.isArray(msg.z)) return;
      const payload = JSON.stringify({ type: 'spec_zombies', id: me.id, z: msg.z.slice(0, 40) });
      for (const w of room.watchers) if (w !== ws && w.readyState === WebSocket.OPEN) w.send(payload);
      return;
    }

    // Iniciar partida: avisa a todos los de la sala (aunque sea un solo jugador)
    if (msg.type === 'room_start') {
      if (room.host !== me.id || me.disconnectedAt) {
        return sendTo(ws, { type: 'room_error', error: 'Solo el anfitrión actual puede iniciar la partida.' });
      }
      room.started = true;
      room.revision = (Number(room.revision) || 0) + 1;
      const state = buildRoomSnapshot(room, clients);
      broadcastRoom(room, { type: 'room_started', code: room.code, by: me.username, members: roomMembers(room).map((p) => p.username), state });
      return;
    }

    if (msg.type === 'move') {
      const coords = [msg.x, msg.y, msg.z, msg.yaw];
      if (!coords.every((v) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 100000)) return;
      me.x = msg.x; me.y = msg.y; me.z = msg.z; me.yaw = msg.yaw;
      me.stateSeq = Number.isSafeInteger(me.stateSeq) ? me.stateSeq + 1 : 1;
      if (typeof msg.health === 'number' && Number.isFinite(msg.health)) me.health = Math.max(0, Math.min(100, msg.health));
      const action = typeof msg.action === 'string' ? msg.action.slice(0, 24) : 'idle';
      const movedPayload = { type: 'player_moved', id: me.id, seq: me.stateSeq, x: me.x, y: me.y, z: me.z, yaw: me.yaw, action, health: me.health };
      broadcastRoom(room, movedPayload, ws);
      sendSpectators(room, movedPayload);
      return;
    }

    if (msg.type === 'shoot') {
      const validVector = (v) => v && typeof v === 'object' &&
        ['x', 'y', 'z'].every((k) => typeof v[k] === 'number' && Number.isFinite(v[k]) && Math.abs(v[k]) <= 100000);
      if (!validVector(msg.origin) || !validVector(msg.direction)) return;
      broadcastRoom(room, {
        type: 'player_shoot', id: me.id, origin: msg.origin,
        direction: msg.direction, weapon: String(msg.weapon || '').slice(0, 40)
      }, ws);
      return;
    }

    // Clanes: chat y aviso de guerra llegan a todos los jugadores conectados
    if (msg.type === 'clan_chat') {
      // solo llega a los miembros del mismo clan (según la base de datos)
      let allowed = new Set();
      try {
        if (process.env.DATABASE_URL && me.accountId) {
          const r = await pool.query(
            `SELECT u.username FROM clan_members m
             JOIN clan_members m2 ON m2.clan_id = m.clan_id
             JOIN users u ON u.id = m2.user_id
             WHERE m.user_id = $1`, [me.accountId]);
          allowed = new Set(r.rows.map((x) => String(x.username).toLowerCase()));
        }
      } catch (e) { /* sin clan */ }
      if (!allowed.size) return;
      const out = JSON.stringify({ ...msg, from: me.username, user: me.username });
      for (const [w, c] of clients) {
        if (w !== ws && w.readyState === WebSocket.OPEN && allowed.has(String(c.username).toLowerCase())) w.send(out);
      }
      return;
    }
    if (msg.type === 'clan_war_start') {
      const out = JSON.stringify({ ...msg, user: me.username });
      for (const w of clients.keys()) if (w !== ws && w.readyState === WebSocket.OPEN) w.send(out);
      return;
    }
    // Logros públicos: se reenvían a la sala
    if (msg.type === 'achievements') {
      const vr = me.room ? rooms.get(me.room) : null;
      if (vr) broadcastRoom(vr, { type: 'achievements', from: me.username, payload: msg.payload }, ws);
      return;
    }

    // Invitaciones de dúo: el servidor valida amistad y presencia en la misma sala.
    if (msg.type === 'duo_invite') {
      const room = me.room ? rooms.get(me.room) : null;
      if (!me.authenticated || !room || !dbReady) {
        sendTo(ws, { type: 'duo_invite_error', error: 'Debes estar conectado a una sala con tu cuenta para invitar.' });
        return;
      }
      const recipient = findUniqueSocketRecipient(
        Array.from(room.members, (memberWs) => [memberWs, clients.get(memberWs)]),
        { sender: ws, targetUsername: String(msg.to || ''), openState: WebSocket.OPEN }
      );
      if (!recipient) {
        sendTo(ws, { type: 'duo_invite_error', error: 'Ese amigo no está conectado en esta sala.' });
        return;
      }
      const [targetWs, target] = recipient;
      if (!target.authenticated || !Number.isSafeInteger(Number(target.accountId))) {
        sendTo(ws, { type: 'duo_invite_error', error: 'El amigo debe entrar con su cuenta.' });
        return;
      }
      try {
        const friendship = await pool.query(
          `SELECT id FROM friend_requests
           WHERE status = 'aceptada'
             AND ((from_user_id = $1 AND to_user_id = $2)
               OR (from_user_id = $2 AND to_user_id = $1))
           LIMIT 1`,
          [me.accountId, target.accountId]
        );
        if (!friendship.rows.length) {
          sendTo(ws, { type: 'duo_invite_error', error: 'Solo puedes invitar a amigos que hayan aceptado tu solicitud.' });
          return;
        }
        if (clients.get(ws) !== me || clients.get(targetWs) !== target ||
            ws.readyState !== WebSocket.OPEN || targetWs.readyState !== WebSocket.OPEN ||
            me.room !== target.room) return;
        sendTo(targetWs, {
          type: 'duo_invite',
          from: me.username,
          to: target.username,
          accepted: !!msg.accepted
        });
      } catch (_) {
        sendTo(ws, { type: 'duo_invite_error', error: 'No se pudo validar la amistad. Inténtalo de nuevo.' });
      }
      return;
    }

    // Chat de voz (WebRTC): solo se reenvía la señalización entre jugadores de la MISMA sala
    if (msg.type === 'rtc_signal') {
      const vroom = me.room ? rooms.get(me.room) : null;
      if (!vroom) return;
      if (JSON.stringify(msg.data || {}).length > 8000) return;
      const recipient = findUniqueSocketRecipient(
        Array.from(vroom.members, (w) => [w, clients.get(w)]),
        {
          sender: ws,
          targetId: String(msg.toId || ''),
          targetUsername: String(msg.to || ''),
          openState: WebSocket.OPEN
        }
      );
      if (!recipient) return;
      const [targetWs] = recipient;
      sendTo(targetWs, { type: 'rtc_signal', from: me.username, fromId: me.id, data: msg.data });
      return;
    }

    // Regalos de inventario: solo el destinatario de esta misma sala los recibe.
    if (msg.type === 'ammo_gift' || msg.type === 'heal_gift') {
      const targetId = typeof msg.targetId === 'string' ? msg.targetId.slice(0, 80) : '';
      const targetWs = Array.from(room.members).find((memberWs) => {
        const member = clients.get(memberWs);
        return member && member.id === targetId && !member.disconnectedAt;
      });
      if (!targetWs || targetWs === ws) return;
      if (msg.type === 'ammo_gift') {
        const ammoType = ['ammo_pistol', 'ammo_rifle'].includes(msg.ammoType) ? msg.ammoType : null;
        const qty = Number(msg.qty);
        const allowedQty = ammoType === 'ammo_pistol' ? 8 : ammoType === 'ammo_rifle' ? 15 : 0;
        if (!ammoType || qty !== allowedQty) return;
        sendTo(targetWs, { type: 'ammo_gift', id: me.id, from: me.username, ammoType, qty });
      } else {
        const hp = Number(msg.hp);
        if (hp !== 30 && hp !== 65) return;
        sendTo(targetWs, { type: 'heal_gift', id: me.id, from: me.username, hp });
      }
      return;
    }

    // Avisos visuales y tácticos: se reenvían al resto de la sala.
    if (['beacon_flare','radar_ping','tactical_ping','team_emote','vehicle_horn','zombie_eliminated'].includes(msg.type)) {
      broadcastRoom(room, { ...msg, id: me.id, username: me.username }, ws);
      return;
    }

    // Revivir compañeros caídos
    if (msg.type === 'set_profile') {
      me.avatar = String(msg.avatar || '').slice(0, 16);
      return;
    }
    if (msg.type === 'revive_downed' || msg.type === 'revive_up') {
      broadcastRoom(room, { type: msg.type, id: me.id, username: me.username, x: Number(msg.x) || 0, z: Number(msg.z) || 0 }, ws);
      return;
    }
    if (msg.type === 'revive_do') {
      const target = roomMembers(room).find((p) => p.username === String(msg.target || ''));
      if (!target) return;
      for (const w of room.members) {
        if (clients.get(w) === target) sendTo(w, { type: 'revive_do', by: me.username });
      }
      broadcastRoom(room, { type: 'revive_up', id: target.id, username: target.username }, ws);
      return;
    }

    if (msg.type === 'chat') {
      const text = String(msg.text || '').trim().slice(0, 120);
      if (!text) return;
      broadcastRoom(room, { type: 'chat_msg', id: me.id, username: me.username, avatar: me.avatar, text });
      return;
    }
  });

  ws.on('close', () => {
    const disconnected = clients.get(ws);
    stopSpectating(ws, 'close', false);
    if (disconnected && disconnected.authenticated && disconnected.room) {
      const room = rooms.get(disconnected.room);
      if (room && room.members.has(ws)) {
        disconnected.disconnectedAt = Date.now();
        room.watchers.delete(ws);
        disconnected.reconnectTimer = setTimeout(() => {
          if (clients.get(ws) !== disconnected || !disconnected.disconnectedAt) return;
          leaveRoom(ws);
          clients.delete(ws);
        }, RECONNECT_GRACE_MS);
        disconnected.reconnectTimer.unref?.();
        room.host = electRoomHost(room, clients, room.host);
        room.revision = (Number(room.revision) || 0) + 1;
        broadcastRoom(room, { type: 'player_disconnected', id: disconnected.id, username: disconnected.username, reconnectWindowMs: RECONNECT_GRACE_MS });
        broadcastRoomUpdate(room);
        return;
      }
    }
    leaveRoom(ws);
    clients.delete(ws);
  });
});

server.listen(port, () => {
  console.log(`Servidor Multijugador y API Dead Horizon activo en puerto ${port}`);
});

          THEN (EXCLUDED.save_data #>> '{stats,distance}')::numeric ELSE 0 END,
        $4::timestamptz
      ) >= (
        CASE WHEN COALESCE(cloud_saves.save_data #>> '{horde,wave}', '') ~ '^[0-9]+
      RETURNING user_id
    `, [auth.id, slot, serialized, incomingUpdatedAt]);
    if (r.rowCount === 0) {
      const exists = await pool.query('SELECT 1 FROM users WHERE id = $1', [auth.id]);
      if (!exists.rows.length) return res.status(404).json({ error: 'La cuenta ya no existe.' });
      return res.status(409).json({ error: 'Existe una partida más reciente en la nube. Se conservaron esos datos.' });
    }
    res.json({ success: true, message: 'Partida sincronizada en Neon Cloud.' });
  } catch (err) {
    console.error('Error en /api/saves/cloud-save:', err.message);
    res.status(500).json({ error: 'No se pudo guardar en la nube. Intenta de nuevo.' });
  }
});

// Caché en memoria para búsquedas instantáneas (TTL: 45 segundos)
const userSearchCache = new Map();

// Buscar si una cuenta existe por nombre o ID antes de agregarla (optimizado e indexado)
app.get('/api/users/search', async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.json({ found: false });
  const key = q.toLowerCase();
  const cached = userSearchCache.get(key);
  if (cached && Date.now() < cached.exp) {
    res.setHeader('X-Cache', 'HIT');
    return res.json(cached.data);
  }
  if (!process.env.DATABASE_URL) return res.json({ found: true, user: { nick: q, id: null } });
  try {
    const r = await pool.query(
      'SELECT id, username, player_id, created_at FROM users WHERE lower(username) = $1 OR lower(player_id) = $1 LIMIT 1',
      [key]
    );
    let data;
    if (!r.rows.length) {
      data = { found: false };
    } else {
      const u = r.rows[0];
      data = { found: true, user: { nick: u.username, id: u.player_id || ('CX-' + u.id), createdAt: u.created_at } };
    }
    userSearchCache.set(key, { data, exp: Date.now() + 45000 });
    if (userSearchCache.size > 200) {
      const oldest = userSearchCache.keys().next().value;
      userSearchCache.delete(oldest);
    }
    res.setHeader('X-Cache', 'MISS');
    return res.json(data);
  } catch (err) {
    return res.status(500).json({ error: 'Error al buscar usuario.' });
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
// Sincronización acumulativa de estadísticas por partida.
// El bloqueo de fila hace que dos dispositivos puedan fusionar en paralelo sin pisarse.
app.post('/api/saves/match-ledger', saveRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const userId = Number(auth.id);
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    return res.status(401).json({ error: 'La sesión no identifica una cuenta válida.' });
  }

  let incoming;
  try {
    incoming = normalizeMatchLedger(req.body?.ledger);
  } catch (err) {
    return res.status(400).json({ error: err.message || 'El registro de partidas no es válido.' });
  }

  let client;
  let transactionStarted = false;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    transactionStarted = true;
    const emptyLedger = JSON.stringify({ version: 1, legacy: {}, runs: {} });
    const inserted = await client.query(
      "INSERT INTO cloud_saves (user_id, save_slot, save_data) VALUES ($1, 'stats-ledger', $2::jsonb) ON CONFLICT (user_id, save_slot) DO NOTHING RETURNING user_id",
      [userId, emptyLedger]
    );
    const current = await client.query(
      "SELECT save_data FROM cloud_saves WHERE user_id = $1 AND save_slot = 'stats-ledger' FOR UPDATE",
      [userId]
    );
    if (!current.rows.length) throw new Error('No se pudo bloquear el registro de estadísticas.');
    let currentLedger;
    if (inserted.rowCount === 1) {
      // Migración de lectura única: el agregado anterior se conserva como base,
      // y a partir de aquí solo se suman registros de partidas identificadas.
      const legacy = await client.query(
        "SELECT save_data FROM cloud_saves WHERE user_id = $1 AND save_slot = 'stats' LIMIT 1",
        [userId]
      );
      currentLedger = normalizeMatchLedger({
        version: 1,
        legacy: legacy.rows[0]?.save_data?.stats || {},
        runs: {}
      });
    } else {
      currentLedger = normalizeMatchLedger(current.rows[0].save_data);
    }
    const merged = mergeMatchLedgers(currentLedger, incoming);
    await client.query(
      "UPDATE cloud_saves SET save_data = $2::jsonb, updated_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND save_slot = 'stats-ledger'",
      [userId, JSON.stringify(merged)]
    );
    await client.query('COMMIT');
    transactionStarted = false;
    return res.json({ success: true, ledger: merged });
  } catch (err) {
    if (client && transactionStarted) {
      try { await client.query('ROLLBACK'); } catch (_) { /* conservar el error original */ }
    }
    console.error('Error en /api/saves/match-ledger:', err.message);
    if (err instanceof RangeError) {
      return res.status(413).json({ error: err.message || 'El registro combinado supera el tamaño permitido.' });
    }
    return res.status(500).json({ error: 'No se pudieron fusionar las estadísticas.' });
  } finally {
    client?.release();
  }
});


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

app.get('/api/verified', (req, res) => {
  const nicks = String(process.env.VERIFIED_NICKS || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  res.json({ ids: [], nicks });
});

// Disponibilidad de un nombre ("name") o apodo ("nick") para un jugador
app.get('/api/identity/check', async (req, res) => {
  const field = String(req.query.field || '');
  const value = String(req.query.value || '').trim();
  const id = String(req.query.id || '');
  if (!['name', 'nick'].includes(field) || !value) return res.json({ available: false });
  if (!process.env.DATABASE_URL) return res.json({ available: true });
  try {
    const claim = await pool.query(
      'SELECT player_id FROM identity_claims WHERE field = $1 AND lower(value) = lower($2) LIMIT 1',
      [field, value]
    );
    if (claim.rows.length && claim.rows[0].player_id !== id) return res.json({ available: false });
    if (field === 'nick') {
      const acc = await pool.query('SELECT 1 FROM users WHERE lower(username) = lower($1) LIMIT 1', [value]);
      if (acc.rows.length) return res.json({ available: false });
    }
    res.json({ available: true });
  } catch (err) {
    res.status(500).json({ available: false });
  }
});

// Reclama nombre y apodo usando exclusivamente la identidad vinculada a la sesión.
app.post('/api/identity/claim', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;

  const fields = {};
  for (const field of ['name', 'nick']) {
    const value = String((req.body || {})[field] || '').trim();
    if (value.length > 40) return res.status(400).json({ success: false, error: 'Nombre demasiado largo.' });
    if (value) fields[field] = value;
  }
  if (!Object.keys(fields).length) {
    return res.status(400).json({ success: false, error: 'Falta el nombre o apodo.' });
  }

  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const account = await client.query(
      'SELECT player_id FROM users WHERE id = $1 FOR UPDATE',
      [auth.id]
    );
    const playerId = String(account.rows[0]?.player_id || '').trim();
    if (!playerId || !PLAYER_ID_RE.test(playerId)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, error: 'La cuenta no tiene un ID de jugador vinculado.' });
    }

    for (const [field, value] of Object.entries(fields)) {
      const taken = await client.query(
        'SELECT 1 FROM identity_claims WHERE field = $1 AND lower(value) = lower($2) AND player_id <> $3 LIMIT 1',
        [field, value, playerId]
      );
      if (taken.rows.length) {
        await client.query('ROLLBACK');
        return res.status(409).json({ success: false, error: 'Ese nombre o apodo ya está en uso.' });
      }
    }

    await client.query('DELETE FROM identity_claims WHERE player_id = $1', [playerId]);
    for (const [field, value] of Object.entries(fields)) {
      await client.query(
        'INSERT INTO identity_claims (player_id, field, value) VALUES ($1, $2, $3)',
        [playerId, field, value]
      );
    }
    await client.query('COMMIT');
    return res.json({ success: true });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error('Error en /api/identity/claim:', err.message);
    return res.status(500).json({ success: false });
  } finally {
    if (client) client.release();
  }
});

// ========================================================
// TIENDA (monedas y artículos). Los precios viven SOLO en el servidor.
// ========================================================
const SHOP_PRICES = {
  neon: 200, gold: 350, crimson: 250, toxic: 180, void: 400, ice: 180,
  nv_scope: 350
};
const SHOP_BANNERS = new Set(['default', 'neon', 'gold', 'crimson', 'toxic', 'void', 'ice']);
const DAILY_COINS = 100;

async function shopState(userId) {
  const u = await pool.query('SELECT coins, banner_id, daily_claim FROM users WHERE id = $1', [userId]);
  if (!u.rows.length) return null;
  const owned = await pool.query('SELECT item_id FROM shop_owned WHERE user_id = $1', [userId]);
  const today = new Date().toISOString().slice(0, 10);
  const claimed = u.rows[0].daily_claim ? new Date(u.rows[0].daily_claim).toISOString().slice(0, 10) === today : false;
  return {
    coins: u.rows[0].coins ?? 350,
    banner: u.rows[0].banner_id || 'default',
    owned: owned.rows.map((r) => r.item_id),
    dailyClaimedToday: claimed
  };
}

// Estado de la tienda del jugador (monedas, artículos, banner)
app.get('/api/shop/state', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const st = await shopState(auth.id);
    if (!st) return res.status(404).json({ error: 'Cuenta no encontrada.' });
    res.json(st);
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cargar la tienda.' });
  }
});

// Compra un artículo: el precio lo decide el servidor, no el navegador
app.post('/api/shop/buy', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const itemId = String((req.body || {}).itemId || '');
  const price = SHOP_PRICES[itemId];
  if (price === undefined) return res.status(400).json({ error: 'Ese artículo no está en la tienda.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    // Serializa compras de la misma cuenta para impedir doble cobro por solicitudes simultáneas.
    const account = await client.query('SELECT coins FROM users WHERE id = $1 FOR UPDATE', [auth.id]);
    if (!account.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Cuenta no encontrada.' });
    }
    const owned = await client.query('SELECT 1 FROM shop_owned WHERE user_id = $1 AND item_id = $2', [auth.id, itemId]);
    if (owned.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ya tienes este artículo.' });
    }
    if (Number(account.rows[0].coins) < price) {
      await client.query('ROLLBACK');
      return res.status(402).json({ error: 'No tienes suficientes monedas.' });
    }
    const debit = await client.query(
      'UPDATE users SET coins = coins - $2 WHERE id = $1 RETURNING coins',
      [auth.id, price]
    );
    await client.query('INSERT INTO shop_owned (user_id, item_id) VALUES ($1, $2)', [auth.id, itemId]);
    await client.query('COMMIT');
    return res.json({ success: true, coins: debit.rows[0].coins, itemId });
  } catch (err) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) {}
    }
    return res.status(500).json({ error: 'No se pudo completar la compra.' });
  } finally {
    if (client) client.release();
  }
});

// Equipa un banner que ya es tuyo
app.post('/api/shop/equip', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const bannerId = String((req.body || {}).bannerId || 'default');
  if (!SHOP_BANNERS.has(bannerId)) return res.status(400).json({ error: 'Banner no válido.' });
  try {
    if (bannerId !== 'default') {
      const owned = await pool.query('SELECT 1 FROM shop_owned WHERE user_id = $1 AND item_id = $2', [auth.id, bannerId]);
      if (!owned.rows.length) return res.status(403).json({ error: 'No tienes ese banner.' });
    }
    await pool.query('UPDATE users SET banner_id = $2 WHERE id = $1', [auth.id, bannerId]);
    res.json({ success: true, banner: bannerId });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo equipar el banner.' });
  }
});

// Monedas diarias: una vez por día (fecha del servidor)
app.post('/api/shop/daily-claim', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const r = await pool.query(
      `UPDATE users SET coins = coins + $2, daily_claim = CURRENT_DATE
       WHERE id = $1 AND (daily_claim IS NULL OR daily_claim < CURRENT_DATE)
       RETURNING coins`,
      [auth.id, DAILY_COINS]
    );
    if (!r.rows.length) return res.status(409).json({ error: 'Ya reclamaste las monedas de hoy.' });
    res.json({ success: true, coins: r.rows[0].coins, added: DAILY_COINS });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo reclamar.' });
  }
});

// Solicitud de amistad (el usuario que envía se toma de la sesión; el destinatario es un apodo)
app.post('/api/friends/request', friendRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const to = String((req.body || {}).to || '').trim();
  if (!to) return res.status(400).json({ error: 'Falta el destinatario.' });
  if (to.length > 40) return res.status(400).json({ error: 'Destinatario no válido.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const sender = await client.query('SELECT username FROM users WHERE id = $1 LIMIT 1', [auth.id]);
    if (!sender.rows.length) {
      await client.query('ROLLBACK');
      return res.status(401).json({ error: 'La cuenta ya no está disponible.' });
    }
    const requesterName = String(sender.rows[0].username || '').trim();
    if (!requesterName) {
      await client.query('ROLLBACK');
      return res.status(401).json({ error: 'La cuenta no tiene un nombre válido.' });
    }
    const recipient = await client.query(
      'SELECT id, username FROM users WHERE lower(username) = lower($1) ORDER BY id LIMIT 2',
      [to]
    );
    if (!recipient.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'No existe ese jugador.' });
    }
    if (recipient.rows.length !== 1) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ese apodo no identifica una cuenta única.' });
    }
    const target = recipient.rows[0];
    if (Number(target.id) === Number(auth.id)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'No puedes agregarte a ti mismo.' });
    }
    // Serializa solicitudes entre el mismo par de cuentas para evitar duplicados simultáneos.
    const firstId = Math.min(Number(auth.id), Number(target.id));
    const secondId = Math.max(Number(auth.id), Number(target.id));
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [firstId, secondId]);
    const existing = await client.query(
      `SELECT status, from_name, to_name FROM friend_requests
       WHERE (from_user_id = $1 AND to_user_id = $2)
          OR (from_user_id = $2 AND to_user_id = $1)
       ORDER BY created_at DESC LIMIT 1`,
      [auth.id, target.id]
    );
    if (existing.rows.length) {
      const row = existing.rows[0];
      if (row.status === 'aceptada') {
        await client.query('COMMIT');
        return res.json({ success: true, status: 'aceptada' });
      }
      if (row.status === 'enviada') {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: row.from_name.toLowerCase() === String(requesterName).toLowerCase()
          ? 'Ya enviaste una solicitud a ese jugador.'
          : 'Ese jugador ya te envió una solicitud.' });
      }
    }
    await client.query(
      'INSERT INTO friend_requests (from_user_id, to_user_id, from_name, to_name, status) VALUES ($1, $2, $3, $4, \'enviada\')',
      [auth.id, target.id, requesterName, target.username]
    );
    await client.query('COMMIT');
    return res.json({ success: true, status: 'enviada' });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    return res.status(500).json({ error: 'No se pudo enviar la solicitud.' });
  } finally {
    if (client) client.release();
  }
});

// ========================================================
// CLANES (tabla real). Un jugador solo puede estar en un clan.
// ========================================================
const CLAN_KEYS_OK = /^[A-Za-z0-9_ -]{3,40}$/;
const CLAN_TAG_OK = /^[A-Za-z0-9]{2,6}$/;

app.get('/api/clans', async (req, res) => {
  if (!requireDB(res)) return;
  try {
    const r = await pool.query(`
      SELECT c.id, c.name, c.tag, c.level, c.max_members AS max, c.buff, c.description AS desc,
             (SELECT COUNT(*) FROM clan_members m WHERE m.clan_id = c.id)::int AS count,
             COALESCE((SELECT array_agg(u.username ORDER BY u.username) FROM clan_members m JOIN users u ON u.id = m.user_id WHERE m.clan_id = c.id), '{}') AS members
      FROM clans c ORDER BY c.created_at`);
    res.json({ clans: r.rows });
  } catch (err) {
    res.status(500).json({ error: 'No se pudieron cargar los clanes.' });
  }
});

app.post('/api/clans', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const b = req.body || {};
  const name = String(b.name || '').trim();
  const tag = String(b.tag || '').trim().toUpperCase();
  const desc = String(b.desc || '').trim().slice(0, 160);
  if (!CLAN_KEYS_OK.test(name)) return res.status(400).json({ error: 'El nombre del clan debe tener de 3 a 40 caracteres.' });
  if (!CLAN_TAG_OK.test(tag)) return res.status(400).json({ error: 'La etiqueta debe tener de 2 a 6 letras o números.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const inClan = await client.query('SELECT 1 FROM clan_members WHERE user_id = $1', [auth.id]);
    if (inClan.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ya perteneces a un clan. Sal de él primero.' });
    }
    const c = await client.query(
      'INSERT INTO clans (name, tag, leader_id, description) VALUES ($1, $2, $3, $4) RETURNING id',
      [name, tag, auth.id, desc]
    );
    await client.query('INSERT INTO clan_members (user_id, clan_id) VALUES ($1, $2)', [auth.id, c.rows[0].id]);
    await client.query('COMMIT');
    return res.status(201).json({ success: true, id: c.rows[0].id });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    return res.status(err.code === '23505' ? 409 : 500).json({ error: err.code === '23505' ? 'Ese nombre, etiqueta o membresía ya existe.' : 'No se pudo crear el clan.' });
  } finally {
    if (client) client.release();
  }
});

app.post('/api/clans/join', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const clanId = Number((req.body || {}).clanId);
  if (!Number.isSafeInteger(clanId) || clanId <= 0) return res.status(400).json({ error: 'Clan no válido.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    // Bloquear la fila del clan serializa las entradas y evita superar max_members.
    const clan = await client.query('SELECT id, max_members FROM clans WHERE id = $1 FOR UPDATE', [clanId]);
    if (!clan.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'El clan no existe.' });
    }
    const inClan = await client.query('SELECT 1 FROM clan_members WHERE user_id = $1', [auth.id]);
    if (inClan.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ya perteneces a un clan.' });
    }
    const count = await client.query('SELECT COUNT(*)::int AS total FROM clan_members WHERE clan_id = $1', [clanId]);
    if (count.rows[0].total >= clan.rows[0].max_members) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'El clan está lleno.' });
    }
    await client.query('INSERT INTO clan_members (user_id, clan_id) VALUES ($1, $2)', [auth.id, clanId]);
    await client.query('COMMIT');
    return res.json({ success: true, clanId });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    return res.status(err.code === '23505' ? 409 : 500).json({ error: err.code === '23505' ? 'Ya perteneces a un clan.' : 'No se pudo unir al clan.' });
  } finally {
    if (client) client.release();
  }
});

app.post('/api/clans/leave', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const r = await client.query('DELETE FROM clan_members WHERE user_id = $1 RETURNING clan_id', [auth.id]);
    if (!r.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'No perteneces a ningún clan.' });
    }
    // La limpieza ocurre dentro de la misma transacción que la salida.
    await client.query(
      'DELETE FROM clans c WHERE c.id = $1 AND NOT EXISTS (SELECT 1 FROM clan_members m WHERE m.clan_id = c.id)',
      [r.rows[0].clan_id]
    );
    await client.query('COMMIT');
    return res.json({ success: true });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    return res.status(500).json({ error: 'No se pudo salir del clan.' });
  } finally {
    if (client) client.release();
  }
});

app.get('/api/clans/mine', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const r = await pool.query('SELECT c.id, c.name, c.tag, c.level, c.buff, c.description AS desc FROM clan_members m JOIN clans c ON c.id = m.clan_id WHERE m.user_id = $1', [auth.id]);
    res.json({ clan: r.rows[0] || null });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cargar tu clan.' });
  }
});

// ========================================================
// AMIGOS: listar y responder solicitudes
// ========================================================
app.get('/api/friends', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const r = await pool.query(
      `SELECT COALESCE(sender.username, fr.from_name) AS from_name,
              COALESCE(recipient.username, fr.to_name) AS to_name,
              COALESCE(sender.player_id, '') AS from_id,
              COALESCE(recipient.player_id, '') AS to_id,
              fr.status
       FROM friend_requests fr
       LEFT JOIN users sender ON sender.id = fr.from_user_id
       LEFT JOIN users recipient ON recipient.id = fr.to_user_id
       WHERE fr.from_user_id = $1 OR fr.to_user_id = $1
       ORDER BY fr.created_at DESC LIMIT 200`, [auth.id]);
    res.json({ friends: r.rows });
  } catch (err) {
    res.status(500).json({ error: 'No se pudieron cargar los amigos.' });
  }
});

// Eliminar una amistad o solicitud: siempre se resuelve por IDs de cuenta, nunca por nombre ambiguo.
app.post('/api/friends/remove', friendRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const name = String((req.body || {}).name || '').trim();
  if (!name || name.length > 40) return res.status(400).json({ error: 'Jugador no válido.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const target = await client.query(
      'SELECT id FROM users WHERE lower(username) = lower($1) ORDER BY id LIMIT 2',
      [name]
    );
    if (target.rows.length !== 1) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'No se encontró una cuenta única para ese jugador.' });
    }
    const targetId = Number(target.rows[0].id);
    if (!Number.isSafeInteger(targetId) || targetId <= 0 || targetId === Number(auth.id)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'No puedes eliminar esa relación.' });
    }
    const removed = await removeFriendRelation(client, auth.id, targetId);
    await client.query('COMMIT');
    res.json({ success: true, removed: removed.rowCount || 0 });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    res.status(500).json({ error: 'No se pudo eliminar la amistad.' });
  } finally {
    if (client) client.release();
  }
});

app.post('/api/friends/respond', friendRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const from = String((req.body || {}).from || '');
  const accept = !!(req.body || {}).accept;
  try {
    const sender = await pool.query(
      'SELECT id FROM users WHERE lower(username) = lower($1) ORDER BY id LIMIT 2',
      [from]
    );
    if (sender.rows.length !== 1) {
      return res.status(404).json({ error: 'No hay una cuenta única para esa solicitud.' });
    }
    const r = await pool.query(
      `UPDATE friend_requests SET status = $3
       WHERE from_user_id = $1 AND to_user_id = $2 AND status = 'enviada' RETURNING id`,
      [sender.rows[0].id, auth.id, accept ? 'aceptada' : 'rechazada']);
    if (!r.rows.length) return res.status(404).json({ error: 'No hay solicitud pendiente de ese jugador.' });
    res.json({ success: true, status: accept ? 'aceptada' : 'rechazada' });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo responder.' });
  }
});

// ========================================================
// CORREO: 💰 Bolsa de Oro por correos (solo cuentas verificadas)
// ========================================================
app.get('/api/mail', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const u = await pool.query('SELECT gold, verified FROM users WHERE id = $1', [auth.id]);
    if (!u.rows.length) return res.status(404).json({ error: 'Cuenta no encontrada.' });
    const m = await pool.query(
      'SELECT id, subject, gold, claimed FROM mails WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50',
      [auth.id]
    );
    res.json({ gold: u.rows[0].gold | 0, verified: !!u.rows[0].verified, mails: m.rows });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cargar el correo.' });
  }
});

app.post('/api/mail/claim', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const id = Number((req.body || {}).id);
  if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Correo no válido.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    // Reclamo y abono forman una sola operación: nunca marcar como cobrado sin entregar el oro.
    const m = await client.query(
      'UPDATE mails SET claimed = true WHERE id = $1 AND user_id = $2 AND claimed = false RETURNING gold',
      [id, auth.id]
    );
    if (!m.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ese correo ya fue reclamado o no existe.' });
    }
    const added = Number(m.rows[0].gold) || 0;
    const u = await client.query('UPDATE users SET gold = gold + $1 WHERE id = $2 RETURNING gold', [added, auth.id]);
    if (!u.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Cuenta no encontrada.' });
    }
    await client.query('COMMIT');
    return res.json({ success: true, added, gold: u.rows[0].gold });
  } catch (err) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) {}
    }
    return res.status(500).json({ error: 'No se pudo reclamar.' });
  } finally {
    if (client) client.release();
  }
});

// ========================================================
// DATOS DEL JUGADOR (logros y progreso del navegador, solo claves permitidas)
// ========================================================
const USER_DATA_KEYS = new Set(['cloneXit.achv95.v1', 'cloneXit.friends.v1', 'cloneXit.skills.v1', 'cloneXit.profileExtra.v1', 'cloneXit.stash.v1']);

app.get('/api/data/:key', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const key = String(req.params.key || '');
  if (!USER_DATA_KEYS.has(key)) return res.status(400).json({ error: 'Clave no permitida.' });
  try {
    const r = await pool.query('SELECT value, updated_at FROM user_data WHERE user_id = $1 AND data_key = $2', [auth.id, key]);
    res.json({ value: r.rows[0] ? r.rows[0].value : null, updatedAt: r.rows[0] ? r.rows[0].updated_at : null });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cargar.' });
  }
});

app.put('/api/data/:key', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const key = String(req.params.key || '');
  if (!USER_DATA_KEYS.has(key)) return res.status(400).json({ error: 'Clave no permitida.' });
  const value = (req.body || {}).value;
  if (value === undefined) return res.status(400).json({ error: 'Falta el valor.' });
  if (JSON.stringify(value).length > 200000) return res.status(413).json({ error: 'Datos demasiado grandes.' });
  try {
    await pool.query(
      `INSERT INTO user_data (user_id, data_key, value, updated_at) VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
       ON CONFLICT (user_id, data_key) DO UPDATE SET value = EXCLUDED.value, updated_at = CURRENT_TIMESTAMP`,
      [auth.id, key, JSON.stringify(value)]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo guardar.' });
  }
});

app.get('/api/health', (req, res) => {
  const ready = dbReady && !!process.env.DATABASE_URL;
  res.status(ready ? 200 : 503).json({
    status: ready ? 'online' : 'degraded',
    database: ready ? 'ready' : 'unavailable',
    reason: ready ? null : (dbInitError || 'db_not_configured'),
    game: 'Dead Horizon Multiplayer Server',
    time: new Date()
  });
});

// ========================================================
// 5. MULTIJUGADOR POR SALAS (WEBSOCKETS)
//    Cada jugador entra a una sala-mundo. Movimiento, disparos y chat
//    solo llegan a los jugadores de esa sala.
// ========================================================
const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });
const clients = new Map();   // ws -> { id, username, room }
const rooms = new Map();     // code -> { code, host, members: Set<ws>, spectators: Set<ws>, watchers: Set<ws>, started, createdAt }
const MAX_SPECTATORS = 10;
const MAX_ROOM = 8;
const RECONNECT_GRACE_MS = 45_000;
const globalHistory = []; // últimos 50 mensajes del chat global

function roomCode() {
  const chars = PLAYER_ID_ALPHABET;
  let c;
  do {
    c = 'CX-' + Array.from(crypto.randomBytes(4), (x) => chars[x % chars.length]).join('');
  } while (rooms.has(c));
  return c;
}

function sendTo(ws, data) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
}

function roomMembers(room, exclude = null) {
  return Array.from(room.members).filter((w) => w !== exclude).map((w) => clients.get(w)).filter(Boolean);
}

function broadcastRoom(room, data, exclude = null) {
  const payload = JSON.stringify(data);
  for (const w of room.members) {
    if (w !== exclude && w.readyState === WebSocket.OPEN) w.send(payload);
  }
}

function broadcastRoomUpdate(room) {
  const members = roomMembers(room);
  const names = members.map((p) => p.username);
  const hostMe = members.find((p) => p.id === room.host && !p.disconnectedAt);
  broadcastRoom(room, {
    type: 'room_update', code: room.code,
    host: hostMe ? hostMe.username : '',
    hostId: hostMe ? hostMe.id : null,
    players: names,
    state: buildRoomSnapshot(room, clients)
  });
}

function leaveRoom(ws) {
  const me = clients.get(ws);
  if (!me || !me.room) return;
  const room = rooms.get(me.room);
  me.room = null;
  if (!room) return;
  room.members.delete(ws);
  room.spectators.delete(ws);
  room.watchers.delete(ws);
  if (room.members.size === 0) {
    for (const w of Array.from(room.spectators)) {
      const c = clients.get(w);
      if (c) c.spectating = null;
      sendTo(w, { type: 'spectate_ended', reason: 'room_closed' });
    }
    room.spectators.clear();
    rooms.delete(room.code);
  } else {
    room.revision = (Number(room.revision) || 0) + 1;
    updateZombieStream(room);
    room.host = electRoomHost(room, clients, room.host);
    broadcastRoom(room, { type: 'player_left', id: me.id });
    sendSpectators(room, { type: 'player_left', id: me.id });
    broadcastRoomUpdate(room);
  }
}

function roomPlayers(room) {
  return roomMembers(room).map((p) => ({
    id: p.id, username: p.username,
    x: Number.isFinite(p.x) ? p.x : 0,
    y: Number.isFinite(p.y) ? p.y : 0,
    z: Number.isFinite(p.z) ? p.z : 16,
    yaw: Number.isFinite(p.yaw) ? p.yaw : 0,
    action: 'idle',
    health: typeof p.health === 'number' ? p.health : 100,
    connected: !p.disconnectedAt
  }));
}

// ---------- modo espectador ----------
// spectators: cuentas que ven la partida desde fuera (no cuentan como jugadores).
// watchers: quienes necesitan ver los infectados del otro jugador (espectadores y jugadores caídos).
function sendSpectators(room, data) {
  if (!room || !room.spectators || room.spectators.size === 0) return;
  const payload = JSON.stringify(data);
  for (const w of room.spectators) if (w.readyState === WebSocket.OPEN) w.send(payload);
}

function updateZombieStream(room) {
  const on = room.watchers.size > 0;
  if (room._stream === on) return;
  room._stream = on;
  broadcastRoom(room, { type: 'spec_stream', on });
}

function stopSpectating(ws, reason = 'stop', notify = true) {
  const me = clients.get(ws);
  if (!me || !me.spectating) return;
  const room = rooms.get(me.spectating);
  me.spectating = null;
  if (room) {
    room.spectators.delete(ws);
    room.watchers.delete(ws);
    updateZombieStream(room);
  }
  if (notify) sendTo(ws, { type: 'spectate_ended', reason });
}

function joinRoom(ws, room) {
  const me = clients.get(ws);
  if (!me || !room || rooms.get(room.code) !== room) return false;
  // Repetir la entrada a la misma sala no debe borrar la sala si el jugador era el último miembro.
  if (me.room === room.code && room.members.has(ws)) {
    const players = roomPlayers(room);
    const hostMe = roomMembers(room).find((p) => p.id === room.host);
    const snapshot = buildRoomSnapshot(room, clients);
    sendTo(ws, { type: 'room_joined', code: room.code, host: hostMe ? hostMe.username : me.username, hostId: room.host, players: players.map((p) => p.username), selfId: me.id, state: snapshot });
    sendTo(ws, { type: 'init', selfId: me.id, players: players.filter((p) => p.id !== me.id), room: snapshot });
    return true;
  }
  leaveRoom(ws);
  // Si la salida anterior cerró esta misma sala, nunca insertar en una referencia huérfana.
  if (rooms.get(room.code) !== room) return false;
  room.members.add(ws);
  me.room = room.code;
  me.roomJoinedAt = Date.now();
  me.disconnectedAt = null;
  if (!Number.isSafeInteger(room.revision)) room.revision = 0;
  room.revision += 1;
  const players = roomPlayers(room);
  const hostMe = roomMembers(room).find((p) => p.id === room.host);
  const snapshot = buildRoomSnapshot(room, clients);
  sendTo(ws, { type: 'room_joined', code: room.code, host: hostMe ? hostMe.username : me.username, hostId: room.host, players: players.map((p) => p.username), selfId: me.id, state: snapshot });
  sendTo(ws, { type: 'init', selfId: me.id, players: players.filter((p) => p.id !== me.id), room: snapshot });
  const joinedPayload = { type: 'player_joined', player: {
    id: me.id, username: me.username,
    x: Number.isFinite(me.x) ? me.x : 0,
    y: Number.isFinite(me.y) ? me.y : 0,
    z: Number.isFinite(me.z) ? me.z : 16,
    yaw: Number.isFinite(me.yaw) ? me.yaw : 0,
    action: 'idle',
    health: Number.isFinite(me.health) ? Math.max(0, Math.min(100, me.health)) : 100,
    seq: Number.isSafeInteger(me.stateSeq) ? me.stateSeq : 0,
    connected: true
  } };
  broadcastRoom(room, joinedPayload, ws);
  sendSpectators(room, joinedPayload);
  if (room.watchers.size > 0) sendTo(ws, { type: 'spec_stream', on: true });
  broadcastRoomUpdate(room);
  return true;
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  const id = 'p_' + crypto.randomBytes(4).toString('hex');
  clients.set(ws, { id, username: 'Superviviente', room: null, friends: new Set(), x: 0, y: 0, z: 16, yaw: 0 });
  sendTo(ws, { type: 'init', selfId: id, players: [] });

  ws.on('message', async (message) => {
    let msg;
    try { msg = JSON.parse(message); } catch (e) { return; }
    const me = clients.get(ws);
    if (!me) return;
    if (!me.joined && msg.type !== 'join' && msg.type !== 'ping') return;

    if (msg.type === 'join') {
      // Una conexión solo puede fijar su identidad una vez.
      if (me.joined) return;
      const suppliedToken = String(msg.token || '').trim();
      if (suppliedToken) {
        try {
          if (!dbReady) throw new Error('Database unavailable');
          const identity = await resolveSocketIdentity(suppliedToken, {
            verify: (token) => jwt.verify(token, JWT_SECRET),
            findUser: async (accountId) => {
              const result = await pool.query(
                'SELECT id, username FROM users WHERE id = $1 LIMIT 1',
                [accountId]
              );
              return result.rows[0] || null;
            }
          });
          if (clients.get(ws) !== me || ws.readyState !== WebSocket.OPEN) return;
          me.accountId = identity.accountId;
          me.username = identity.username;
          me.authenticated = true;
        } catch (e) {
          sendTo(ws, { type: 'auth_error', error: 'Sesión no válida. Vuelve a iniciar sesión.' });
          ws.close(4001, 'Invalid authentication');
          return;
        }
      } else {
        // Los invitados no pueden elegir el nombre de una cuenta existente.
        me.username = 'Invitado_' + me.id.slice(-6);
        me.authenticated = false;
      }
      me.joined = true;
      me.avatar = String(msg.avatar || me.avatar || '').slice(0, 16);
      const resumed = me.authenticated
        ? rebindDisconnectedSession({ socket: ws, client: me, clients, rooms, now: Date.now() })
        : null;
      sendTo(ws, { type: 'global_history', messages: globalHistory });
      if (resumed && resumed.room) {
        const room = resumed.room;
        const snapshot = buildRoomSnapshot(room, clients);
        const players = roomPlayers(room);
        const hostMe = roomMembers(room).find((p) => p.id === room.host && !p.disconnectedAt);
        sendTo(ws, { type: 'room_joined', code: room.code, host: hostMe ? hostMe.username : '', hostId: room.host, players: players.map((p) => p.username), selfId: me.id, resumed: true, state: snapshot });
        sendTo(ws, { type: 'init', selfId: me.id, players: players.filter((p) => p.id !== me.id), room: snapshot });
        broadcastRoom(room, { type: 'player_reconnected', id: me.id, username: me.username, state: snapshot }, ws);
        broadcastRoomUpdate(room);
      }
      return;
    }

    // ---------- chat global ----------
    if (msg.type === 'global_chat') {
      const text = String(msg.text || '').trim().slice(0, 200);
      if (!text) return;
      const entry = { username: me.username, avatar: me.avatar, text, ts: Date.now() };
      globalHistory.push(entry);
      if (globalHistory.length > 50) globalHistory.shift();
      const payload = JSON.stringify({ type: 'global_chat', ...entry });
      for (const w of clients.keys()) {
        if (w.readyState === WebSocket.OPEN) w.send(payload);
      }
      return;
    }

    // ---------- mensajes privados (guardados; notifican si está conectado) ----------
    if (msg.type === 'dm') {
      if (!me.authenticated || !Number.isSafeInteger(Number(me.accountId))) {
        return sendTo(ws, { type: 'dm_error', error: 'Inicia sesión para enviar mensajes privados.' });
      }
      const to = String(msg.to || '').trim().slice(0, 40);
      const text = String(msg.text || '').trim().slice(0, 300);
      if (!to || !text) return;
      let recipient;
      try {
        const lookup = await pool.query(
          'SELECT id, username FROM users WHERE lower(username) = lower($1) LIMIT 2',
          [to]
        );
        if (lookup.rows.length !== 1) {
          return sendTo(ws, { type: 'dm_error', error: lookup.rows.length ? 'El nombre del destinatario no es único.' : 'No existe ese jugador.' });
        }
        recipient = lookup.rows[0];
        if (Number(recipient.id) === Number(me.accountId)) {
          return sendTo(ws, { type: 'dm_error', error: 'No puedes escribirte a ti mismo.' });
        }
        await pool.query(
          'INSERT INTO direct_messages (from_user_id, to_user_id, from_name, to_name, text) VALUES ($1, $2, $3, $4, $5)',
          [me.accountId, recipient.id, me.username, recipient.username, text]
        );
      } catch (err) {
        return sendTo(ws, { type: 'dm_error', error: 'No se pudo guardar el mensaje.' });
      }
      const entry = { type: 'dm', from: me.username, avatar: me.avatar, to: recipient.username, text, ts: Date.now() };
      let delivered = false;
      for (const [w, c] of clients) {
        if (Number(c.accountId) === Number(recipient.id) && c.authenticated && w.readyState === WebSocket.OPEN) {
          w.send(JSON.stringify(entry));
          delivered = true;
        }
      }
      sendTo(ws, { ...entry, delivered });
      return;
    }

    if (msg.type === 'dm_history') {
      const other = String(msg.with || '').trim().slice(0, 40);
      if (!me.authenticated || !other || !process.env.DATABASE_URL) {
        return sendTo(ws, { type: 'dm_history', with: other, messages: [] });
      }
      try {
        const lookup = await pool.query(
          'SELECT id, username FROM users WHERE lower(username) = lower($1) LIMIT 2',
          [other]
        );
        if (lookup.rows.length !== 1) {
          return sendTo(ws, { type: 'dm_error', error: 'No se encontró una cuenta única para esa conversación.' });
        }
        const otherId = Number(lookup.rows[0].id);
        const r = await pool.query(
          `SELECT from_name, to_name, text, created_at FROM direct_messages
           WHERE (from_user_id = $1 AND to_user_id = $2)
              OR (from_user_id = $2 AND to_user_id = $1)
           ORDER BY created_at DESC LIMIT 50`,
          [me.accountId, otherId]
        );
        sendTo(ws, { type: 'dm_history', with: other, messages: r.rows.reverse().map((x) => ({
          from: x.from_name, to: x.to_name, text: x.text, ts: new Date(x.created_at).getTime()
        })) });
      } catch (err) {
        sendTo(ws, { type: 'dm_error', error: 'No se pudo cargar la conversación.' });
      }
      return;
    }

    if (msg.type === 'room_list') {
      const list = Array.from(rooms.values())
        .filter((r) => r.members.size > 0)
        .map((r) => ({ code: r.code, count: r.members.size, names: roomMembers(r).map((p) => p.username).slice(0, 8) }));
      sendTo(ws, { type: 'room_list', rooms: list });
      return;
    }

    if (msg.type === 'room_create') {
      const room = { code: roomCode(), host: me.id, members: new Set(), spectators: new Set(), watchers: new Set(), started: false, revision: 1, zombies: [], zombieSeq: 0, zombieUpdatedAt: 0, createdAt: Date.now() };
      rooms.set(room.code, room);
      joinRoom(ws, room);
      return;
    }

    if (msg.type === 'room_join') {
      const code = String(msg.code || '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) return sendTo(ws, { type: 'room_error', error: 'Esa sala no existe o ya se cerró.' });
      const admission = checkRoomAdmission(
        Array.from(room.members, (memberWs) => [memberWs, clients.get(memberWs)]),
        { socket: ws, accountId: me.accountId, authenticated: me.authenticated },
        MAX_ROOM
      );
      if (admission.reason === 'duplicate_account') {
        return sendTo(ws, { type: 'room_error', error: 'Esta cuenta ya tiene una sesión dentro de esa sala.' });
      }
      if (admission.reason === 'full') return sendTo(ws, { type: 'room_error', error: 'La sala está llena.' });
      if (!joinRoom(ws, room)) return sendTo(ws, { type: 'room_error', error: 'La sala cambió mientras intentabas entrar. Actualiza la lista.' });
      return;
    }

    if (msg.type === 'room_leave') {
      leaveRoom(ws);
      sendTo(ws, { type: 'room_left' });
      return;
    }

    // ---------- ver la partida de un amigo en vivo ----------
    // Lista de amigos del jugador (solo nombres): sirve para decidir quién puede verle la partida
    if (msg.type === 'set_friends') {
      const names = Array.isArray(msg.names) ? msg.names : [];
      me.friends = new Set(names.slice(0, 300).map((n) => String(n || '').trim().toLowerCase()).filter(Boolean));
      return;
    }

    if (msg.type === 'spectate_friend') {
      const wanted = String(msg.target || '').trim().toLowerCase();
      if (!wanted) return;
      if (!me.authenticated || !Number.isSafeInteger(Number(me.accountId))) {
        return sendTo(ws, { type: 'spectate_error', error: 'Inicia sesión para usar el modo espectador.' });
      }
      if (wanted === me.username.toLowerCase()) return sendTo(ws, { type: 'spectate_error', error: 'No puedes verte a ti mismo.' });
      const matches = [];
      for (const [w, c] of clients) {
        if (w !== ws && c.username.toLowerCase() === wanted && c.room && c.authenticated) matches.push([w, c]);
      }
      if (matches.length !== 1) {
        return sendTo(ws, { type: 'spectate_error', error: matches.length ? 'Hay varias cuentas con ese nombre; no se puede identificar al jugador.' : 'Ese jugador no está en una partida ahora.' });
      }
      const [targetWs, target] = matches[0];
      const troom = rooms.get(target.room);
      if (!troom) return sendTo(ws, { type: 'spectate_error', error: 'Ese jugador no está en una partida ahora.' });
      // La autorización se consulta en la base de datos; no se confía en la lista enviada por el navegador.
      try {
        const friendship = await pool.query(
          `SELECT 1 FROM friend_requests
           WHERE status = 'aceptada'
             AND ((from_user_id = $1 AND to_user_id = $2)
               OR (from_user_id = $2 AND to_user_id = $1))
           LIMIT 1`,
          [target.accountId, me.accountId]
        );
        if (!friendship.rows.length) {
          return sendTo(ws, { type: 'spectate_error', error: 'Solo puedes ver partidas de jugadores que sean tus amigos.' });
        }
        // Revalidar ambos sockets después del await para no adjuntar conexiones cerradas o movidas.
        if (clients.get(ws) !== me || ws.readyState !== WebSocket.OPEN ||
            clients.get(targetWs) !== target || target.room !== troom.code ||
            rooms.get(troom.code) !== troom) return;
      } catch (err) {
        return sendTo(ws, { type: 'spectate_error', error: 'No se pudo verificar la amistad.' });
      }
      if (!troom.started) return sendTo(ws, { type: 'spectate_error', error: 'Su partida todavía no empezó.' });
      if (troom.spectators.size >= MAX_SPECTATORS) return sendTo(ws, { type: 'spectate_error', error: 'Ya hay demasiados espectadores en esa partida.' });
      stopSpectating(ws, 'switch', false);
      leaveRoom(ws);
      troom.spectators.add(ws);
      troom.watchers.add(ws);
      me.spectating = troom.code;
      sendTo(ws, { type: 'spectate_started', code: troom.code, target: target.username, targetId: target.id, players: roomPlayers(troom) });
      sendTo(targetWs, { type: 'spectated_by', username: me.username });
      updateZombieStream(troom);
      return;
    }

    if (msg.type === 'spectate_stop') {
      stopSpectating(ws, 'stop');
      return;
    }

    const room = me.room ? rooms.get(me.room) : null;
    if (!room) return; // sin sala no hay sincronización

    // Solo el anfitrión puede publicar el estado autoritativo de infectados.
    // El servidor valida y conserva la última instantánea para entradas y reconexiones.
    if (msg.type === 'zombie_state') {
      const accepted = acceptHostZombieSnapshot(room, me.id, msg.z, Date.now());
      if (!accepted) return;
      broadcastRoom(room, {
        type: 'zombie_state', hostId: me.id, seq: accepted.seq, z: accepted.zombies
      }, ws);
      return;
    }

    // Un jugador caído pide ver los infectados del compañero al que observa
    if (msg.type === 'spec_watch') {
      if (msg.on) room.watchers.add(ws); else room.watchers.delete(ws);
      updateZombieStream(room);
      return;
    }

    // Instantánea de infectados cercanos (solo se reenvía a quien la pidió)
    if (msg.type === 'spec_zombies') {
      if (!room.watchers.size || !Array.isArray(msg.z)) return;
      const payload = JSON.stringify({ type: 'spec_zombies', id: me.id, z: msg.z.slice(0, 40) });
      for (const w of room.watchers) if (w !== ws && w.readyState === WebSocket.OPEN) w.send(payload);
      return;
    }

    // Iniciar partida: avisa a todos los de la sala (aunque sea un solo jugador)
    if (msg.type === 'room_start') {
      if (room.host !== me.id || me.disconnectedAt) {
        return sendTo(ws, { type: 'room_error', error: 'Solo el anfitrión actual puede iniciar la partida.' });
      }
      room.started = true;
      room.revision = (Number(room.revision) || 0) + 1;
      const state = buildRoomSnapshot(room, clients);
      broadcastRoom(room, { type: 'room_started', code: room.code, by: me.username, members: roomMembers(room).map((p) => p.username), state });
      return;
    }

    if (msg.type === 'move') {
      const coords = [msg.x, msg.y, msg.z, msg.yaw];
      if (!coords.every((v) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 100000)) return;
      me.x = msg.x; me.y = msg.y; me.z = msg.z; me.yaw = msg.yaw;
      me.stateSeq = Number.isSafeInteger(me.stateSeq) ? me.stateSeq + 1 : 1;
      if (typeof msg.health === 'number' && Number.isFinite(msg.health)) me.health = Math.max(0, Math.min(100, msg.health));
      const action = typeof msg.action === 'string' ? msg.action.slice(0, 24) : 'idle';
      const movedPayload = { type: 'player_moved', id: me.id, seq: me.stateSeq, x: me.x, y: me.y, z: me.z, yaw: me.yaw, action, health: me.health };
      broadcastRoom(room, movedPayload, ws);
      sendSpectators(room, movedPayload);
      return;
    }

    if (msg.type === 'shoot') {
      const validVector = (v) => v && typeof v === 'object' &&
        ['x', 'y', 'z'].every((k) => typeof v[k] === 'number' && Number.isFinite(v[k]) && Math.abs(v[k]) <= 100000);
      if (!validVector(msg.origin) || !validVector(msg.direction)) return;
      broadcastRoom(room, {
        type: 'player_shoot', id: me.id, origin: msg.origin,
        direction: msg.direction, weapon: String(msg.weapon || '').slice(0, 40)
      }, ws);
      return;
    }

    // Clanes: chat y aviso de guerra llegan a todos los jugadores conectados
    if (msg.type === 'clan_chat') {
      // solo llega a los miembros del mismo clan (según la base de datos)
      let allowed = new Set();
      try {
        if (process.env.DATABASE_URL && me.accountId) {
          const r = await pool.query(
            `SELECT u.username FROM clan_members m
             JOIN clan_members m2 ON m2.clan_id = m.clan_id
             JOIN users u ON u.id = m2.user_id
             WHERE m.user_id = $1`, [me.accountId]);
          allowed = new Set(r.rows.map((x) => String(x.username).toLowerCase()));
        }
      } catch (e) { /* sin clan */ }
      if (!allowed.size) return;
      const out = JSON.stringify({ ...msg, from: me.username, user: me.username });
      for (const [w, c] of clients) {
        if (w !== ws && w.readyState === WebSocket.OPEN && allowed.has(String(c.username).toLowerCase())) w.send(out);
      }
      return;
    }
    if (msg.type === 'clan_war_start') {
      const out = JSON.stringify({ ...msg, user: me.username });
      for (const w of clients.keys()) if (w !== ws && w.readyState === WebSocket.OPEN) w.send(out);
      return;
    }
    // Logros públicos: se reenvían a la sala
    if (msg.type === 'achievements') {
      const vr = me.room ? rooms.get(me.room) : null;
      if (vr) broadcastRoom(vr, { type: 'achievements', from: me.username, payload: msg.payload }, ws);
      return;
    }

    // Invitaciones de dúo: el servidor valida amistad y presencia en la misma sala.
    if (msg.type === 'duo_invite') {
      const room = me.room ? rooms.get(me.room) : null;
      if (!me.authenticated || !room || !dbReady) {
        sendTo(ws, { type: 'duo_invite_error', error: 'Debes estar conectado a una sala con tu cuenta para invitar.' });
        return;
      }
      const recipient = findUniqueSocketRecipient(
        Array.from(room.members, (memberWs) => [memberWs, clients.get(memberWs)]),
        { sender: ws, targetUsername: String(msg.to || ''), openState: WebSocket.OPEN }
      );
      if (!recipient) {
        sendTo(ws, { type: 'duo_invite_error', error: 'Ese amigo no está conectado en esta sala.' });
        return;
      }
      const [targetWs, target] = recipient;
      if (!target.authenticated || !Number.isSafeInteger(Number(target.accountId))) {
        sendTo(ws, { type: 'duo_invite_error', error: 'El amigo debe entrar con su cuenta.' });
        return;
      }
      try {
        const friendship = await pool.query(
          `SELECT id FROM friend_requests
           WHERE status = 'aceptada'
             AND ((from_user_id = $1 AND to_user_id = $2)
               OR (from_user_id = $2 AND to_user_id = $1))
           LIMIT 1`,
          [me.accountId, target.accountId]
        );
        if (!friendship.rows.length) {
          sendTo(ws, { type: 'duo_invite_error', error: 'Solo puedes invitar a amigos que hayan aceptado tu solicitud.' });
          return;
        }
        if (clients.get(ws) !== me || clients.get(targetWs) !== target ||
            ws.readyState !== WebSocket.OPEN || targetWs.readyState !== WebSocket.OPEN ||
            me.room !== target.room) return;
        sendTo(targetWs, {
          type: 'duo_invite',
          from: me.username,
          to: target.username,
          accepted: !!msg.accepted
        });
      } catch (_) {
        sendTo(ws, { type: 'duo_invite_error', error: 'No se pudo validar la amistad. Inténtalo de nuevo.' });
      }
      return;
    }

    // Chat de voz (WebRTC): solo se reenvía la señalización entre jugadores de la MISMA sala
    if (msg.type === 'rtc_signal') {
      const vroom = me.room ? rooms.get(me.room) : null;
      if (!vroom) return;
      if (JSON.stringify(msg.data || {}).length > 8000) return;
      const recipient = findUniqueSocketRecipient(
        Array.from(vroom.members, (w) => [w, clients.get(w)]),
        {
          sender: ws,
          targetId: String(msg.toId || ''),
          targetUsername: String(msg.to || ''),
          openState: WebSocket.OPEN
        }
      );
      if (!recipient) return;
      const [targetWs] = recipient;
      sendTo(targetWs, { type: 'rtc_signal', from: me.username, fromId: me.id, data: msg.data });
      return;
    }

    // Regalos de inventario: solo el destinatario de esta misma sala los recibe.
    if (msg.type === 'ammo_gift' || msg.type === 'heal_gift') {
      const targetId = typeof msg.targetId === 'string' ? msg.targetId.slice(0, 80) : '';
      const targetWs = Array.from(room.members).find((memberWs) => {
        const member = clients.get(memberWs);
        return member && member.id === targetId && !member.disconnectedAt;
      });
      if (!targetWs || targetWs === ws) return;
      if (msg.type === 'ammo_gift') {
        const ammoType = ['ammo_pistol', 'ammo_rifle'].includes(msg.ammoType) ? msg.ammoType : null;
        const qty = Number(msg.qty);
        const allowedQty = ammoType === 'ammo_pistol' ? 8 : ammoType === 'ammo_rifle' ? 15 : 0;
        if (!ammoType || qty !== allowedQty) return;
        sendTo(targetWs, { type: 'ammo_gift', id: me.id, from: me.username, ammoType, qty });
      } else {
        const hp = Number(msg.hp);
        if (hp !== 30 && hp !== 65) return;
        sendTo(targetWs, { type: 'heal_gift', id: me.id, from: me.username, hp });
      }
      return;
    }

    // Avisos visuales y tácticos: se reenvían al resto de la sala.
    if (['beacon_flare','radar_ping','tactical_ping','team_emote','vehicle_horn','zombie_eliminated'].includes(msg.type)) {
      broadcastRoom(room, { ...msg, id: me.id, username: me.username }, ws);
      return;
    }

    // Revivir compañeros caídos
    if (msg.type === 'set_profile') {
      me.avatar = String(msg.avatar || '').slice(0, 16);
      return;
    }
    if (msg.type === 'revive_downed' || msg.type === 'revive_up') {
      broadcastRoom(room, { type: msg.type, id: me.id, username: me.username, x: Number(msg.x) || 0, z: Number(msg.z) || 0 }, ws);
      return;
    }
    if (msg.type === 'revive_do') {
      const target = roomMembers(room).find((p) => p.username === String(msg.target || ''));
      if (!target) return;
      for (const w of room.members) {
        if (clients.get(w) === target) sendTo(w, { type: 'revive_do', by: me.username });
      }
      broadcastRoom(room, { type: 'revive_up', id: target.id, username: target.username }, ws);
      return;
    }

    if (msg.type === 'chat') {
      const text = String(msg.text || '').trim().slice(0, 120);
      if (!text) return;
      broadcastRoom(room, { type: 'chat_msg', id: me.id, username: me.username, avatar: me.avatar, text });
      return;
    }
  });

  ws.on('close', () => {
    const disconnected = clients.get(ws);
    stopSpectating(ws, 'close', false);
    if (disconnected && disconnected.authenticated && disconnected.room) {
      const room = rooms.get(disconnected.room);
      if (room && room.members.has(ws)) {
        disconnected.disconnectedAt = Date.now();
        room.watchers.delete(ws);
        disconnected.reconnectTimer = setTimeout(() => {
          if (clients.get(ws) !== disconnected || !disconnected.disconnectedAt) return;
          leaveRoom(ws);
          clients.delete(ws);
        }, RECONNECT_GRACE_MS);
        disconnected.reconnectTimer.unref?.();
        room.host = electRoomHost(room, clients, room.host);
        room.revision = (Number(room.revision) || 0) + 1;
        broadcastRoom(room, { type: 'player_disconnected', id: disconnected.id, username: disconnected.username, reconnectWindowMs: RECONNECT_GRACE_MS });
        broadcastRoomUpdate(room);
        return;
      }
    }
    leaveRoom(ws);
    clients.delete(ws);
  });
});

server.listen(port, () => {
  console.log(`Servidor Multijugador y API Dead Horizon activo en puerto ${port}`);
});

          THEN (cloud_saves.save_data #>> '{horde,wave}')::numeric ELSE 0 END,
        CASE WHEN COALESCE(cloud_saves.save_data #>> '{stats,kills}', '') ~ '^[0-9]+
      RETURNING user_id
    `, [auth.id, slot, serialized, incomingUpdatedAt]);
    if (r.rowCount === 0) {
      const exists = await pool.query('SELECT 1 FROM users WHERE id = $1', [auth.id]);
      if (!exists.rows.length) return res.status(404).json({ error: 'La cuenta ya no existe.' });
      return res.status(409).json({ error: 'Existe una partida más reciente en la nube. Se conservaron esos datos.' });
    }
    res.json({ success: true, message: 'Partida sincronizada en Neon Cloud.' });
  } catch (err) {
    console.error('Error en /api/saves/cloud-save:', err.message);
    res.status(500).json({ error: 'No se pudo guardar en la nube. Intenta de nuevo.' });
  }
});

// Caché en memoria para búsquedas instantáneas (TTL: 45 segundos)
const userSearchCache = new Map();

// Buscar si una cuenta existe por nombre o ID antes de agregarla (optimizado e indexado)
app.get('/api/users/search', async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.json({ found: false });
  const key = q.toLowerCase();
  const cached = userSearchCache.get(key);
  if (cached && Date.now() < cached.exp) {
    res.setHeader('X-Cache', 'HIT');
    return res.json(cached.data);
  }
  if (!process.env.DATABASE_URL) return res.json({ found: true, user: { nick: q, id: null } });
  try {
    const r = await pool.query(
      'SELECT id, username, player_id, created_at FROM users WHERE lower(username) = $1 OR lower(player_id) = $1 LIMIT 1',
      [key]
    );
    let data;
    if (!r.rows.length) {
      data = { found: false };
    } else {
      const u = r.rows[0];
      data = { found: true, user: { nick: u.username, id: u.player_id || ('CX-' + u.id), createdAt: u.created_at } };
    }
    userSearchCache.set(key, { data, exp: Date.now() + 45000 });
    if (userSearchCache.size > 200) {
      const oldest = userSearchCache.keys().next().value;
      userSearchCache.delete(oldest);
    }
    res.setHeader('X-Cache', 'MISS');
    return res.json(data);
  } catch (err) {
    return res.status(500).json({ error: 'Error al buscar usuario.' });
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
// Sincronización acumulativa de estadísticas por partida.
// El bloqueo de fila hace que dos dispositivos puedan fusionar en paralelo sin pisarse.
app.post('/api/saves/match-ledger', saveRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const userId = Number(auth.id);
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    return res.status(401).json({ error: 'La sesión no identifica una cuenta válida.' });
  }

  let incoming;
  try {
    incoming = normalizeMatchLedger(req.body?.ledger);
  } catch (err) {
    return res.status(400).json({ error: err.message || 'El registro de partidas no es válido.' });
  }

  let client;
  let transactionStarted = false;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    transactionStarted = true;
    const emptyLedger = JSON.stringify({ version: 1, legacy: {}, runs: {} });
    const inserted = await client.query(
      "INSERT INTO cloud_saves (user_id, save_slot, save_data) VALUES ($1, 'stats-ledger', $2::jsonb) ON CONFLICT (user_id, save_slot) DO NOTHING RETURNING user_id",
      [userId, emptyLedger]
    );
    const current = await client.query(
      "SELECT save_data FROM cloud_saves WHERE user_id = $1 AND save_slot = 'stats-ledger' FOR UPDATE",
      [userId]
    );
    if (!current.rows.length) throw new Error('No se pudo bloquear el registro de estadísticas.');
    let currentLedger;
    if (inserted.rowCount === 1) {
      // Migración de lectura única: el agregado anterior se conserva como base,
      // y a partir de aquí solo se suman registros de partidas identificadas.
      const legacy = await client.query(
        "SELECT save_data FROM cloud_saves WHERE user_id = $1 AND save_slot = 'stats' LIMIT 1",
        [userId]
      );
      currentLedger = normalizeMatchLedger({
        version: 1,
        legacy: legacy.rows[0]?.save_data?.stats || {},
        runs: {}
      });
    } else {
      currentLedger = normalizeMatchLedger(current.rows[0].save_data);
    }
    const merged = mergeMatchLedgers(currentLedger, incoming);
    await client.query(
      "UPDATE cloud_saves SET save_data = $2::jsonb, updated_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND save_slot = 'stats-ledger'",
      [userId, JSON.stringify(merged)]
    );
    await client.query('COMMIT');
    transactionStarted = false;
    return res.json({ success: true, ledger: merged });
  } catch (err) {
    if (client && transactionStarted) {
      try { await client.query('ROLLBACK'); } catch (_) { /* conservar el error original */ }
    }
    console.error('Error en /api/saves/match-ledger:', err.message);
    if (err instanceof RangeError) {
      return res.status(413).json({ error: err.message || 'El registro combinado supera el tamaño permitido.' });
    }
    return res.status(500).json({ error: 'No se pudieron fusionar las estadísticas.' });
  } finally {
    client?.release();
  }
});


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

app.get('/api/verified', (req, res) => {
  const nicks = String(process.env.VERIFIED_NICKS || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  res.json({ ids: [], nicks });
});

// Disponibilidad de un nombre ("name") o apodo ("nick") para un jugador
app.get('/api/identity/check', async (req, res) => {
  const field = String(req.query.field || '');
  const value = String(req.query.value || '').trim();
  const id = String(req.query.id || '');
  if (!['name', 'nick'].includes(field) || !value) return res.json({ available: false });
  if (!process.env.DATABASE_URL) return res.json({ available: true });
  try {
    const claim = await pool.query(
      'SELECT player_id FROM identity_claims WHERE field = $1 AND lower(value) = lower($2) LIMIT 1',
      [field, value]
    );
    if (claim.rows.length && claim.rows[0].player_id !== id) return res.json({ available: false });
    if (field === 'nick') {
      const acc = await pool.query('SELECT 1 FROM users WHERE lower(username) = lower($1) LIMIT 1', [value]);
      if (acc.rows.length) return res.json({ available: false });
    }
    res.json({ available: true });
  } catch (err) {
    res.status(500).json({ available: false });
  }
});

// Reclama nombre y apodo usando exclusivamente la identidad vinculada a la sesión.
app.post('/api/identity/claim', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;

  const fields = {};
  for (const field of ['name', 'nick']) {
    const value = String((req.body || {})[field] || '').trim();
    if (value.length > 40) return res.status(400).json({ success: false, error: 'Nombre demasiado largo.' });
    if (value) fields[field] = value;
  }
  if (!Object.keys(fields).length) {
    return res.status(400).json({ success: false, error: 'Falta el nombre o apodo.' });
  }

  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const account = await client.query(
      'SELECT player_id FROM users WHERE id = $1 FOR UPDATE',
      [auth.id]
    );
    const playerId = String(account.rows[0]?.player_id || '').trim();
    if (!playerId || !PLAYER_ID_RE.test(playerId)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, error: 'La cuenta no tiene un ID de jugador vinculado.' });
    }

    for (const [field, value] of Object.entries(fields)) {
      const taken = await client.query(
        'SELECT 1 FROM identity_claims WHERE field = $1 AND lower(value) = lower($2) AND player_id <> $3 LIMIT 1',
        [field, value, playerId]
      );
      if (taken.rows.length) {
        await client.query('ROLLBACK');
        return res.status(409).json({ success: false, error: 'Ese nombre o apodo ya está en uso.' });
      }
    }

    await client.query('DELETE FROM identity_claims WHERE player_id = $1', [playerId]);
    for (const [field, value] of Object.entries(fields)) {
      await client.query(
        'INSERT INTO identity_claims (player_id, field, value) VALUES ($1, $2, $3)',
        [playerId, field, value]
      );
    }
    await client.query('COMMIT');
    return res.json({ success: true });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error('Error en /api/identity/claim:', err.message);
    return res.status(500).json({ success: false });
  } finally {
    if (client) client.release();
  }
});

// ========================================================
// TIENDA (monedas y artículos). Los precios viven SOLO en el servidor.
// ========================================================
const SHOP_PRICES = {
  neon: 200, gold: 350, crimson: 250, toxic: 180, void: 400, ice: 180,
  nv_scope: 350
};
const SHOP_BANNERS = new Set(['default', 'neon', 'gold', 'crimson', 'toxic', 'void', 'ice']);
const DAILY_COINS = 100;

async function shopState(userId) {
  const u = await pool.query('SELECT coins, banner_id, daily_claim FROM users WHERE id = $1', [userId]);
  if (!u.rows.length) return null;
  const owned = await pool.query('SELECT item_id FROM shop_owned WHERE user_id = $1', [userId]);
  const today = new Date().toISOString().slice(0, 10);
  const claimed = u.rows[0].daily_claim ? new Date(u.rows[0].daily_claim).toISOString().slice(0, 10) === today : false;
  return {
    coins: u.rows[0].coins ?? 350,
    banner: u.rows[0].banner_id || 'default',
    owned: owned.rows.map((r) => r.item_id),
    dailyClaimedToday: claimed
  };
}

// Estado de la tienda del jugador (monedas, artículos, banner)
app.get('/api/shop/state', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const st = await shopState(auth.id);
    if (!st) return res.status(404).json({ error: 'Cuenta no encontrada.' });
    res.json(st);
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cargar la tienda.' });
  }
});

// Compra un artículo: el precio lo decide el servidor, no el navegador
app.post('/api/shop/buy', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const itemId = String((req.body || {}).itemId || '');
  const price = SHOP_PRICES[itemId];
  if (price === undefined) return res.status(400).json({ error: 'Ese artículo no está en la tienda.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    // Serializa compras de la misma cuenta para impedir doble cobro por solicitudes simultáneas.
    const account = await client.query('SELECT coins FROM users WHERE id = $1 FOR UPDATE', [auth.id]);
    if (!account.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Cuenta no encontrada.' });
    }
    const owned = await client.query('SELECT 1 FROM shop_owned WHERE user_id = $1 AND item_id = $2', [auth.id, itemId]);
    if (owned.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ya tienes este artículo.' });
    }
    if (Number(account.rows[0].coins) < price) {
      await client.query('ROLLBACK');
      return res.status(402).json({ error: 'No tienes suficientes monedas.' });
    }
    const debit = await client.query(
      'UPDATE users SET coins = coins - $2 WHERE id = $1 RETURNING coins',
      [auth.id, price]
    );
    await client.query('INSERT INTO shop_owned (user_id, item_id) VALUES ($1, $2)', [auth.id, itemId]);
    await client.query('COMMIT');
    return res.json({ success: true, coins: debit.rows[0].coins, itemId });
  } catch (err) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) {}
    }
    return res.status(500).json({ error: 'No se pudo completar la compra.' });
  } finally {
    if (client) client.release();
  }
});

// Equipa un banner que ya es tuyo
app.post('/api/shop/equip', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const bannerId = String((req.body || {}).bannerId || 'default');
  if (!SHOP_BANNERS.has(bannerId)) return res.status(400).json({ error: 'Banner no válido.' });
  try {
    if (bannerId !== 'default') {
      const owned = await pool.query('SELECT 1 FROM shop_owned WHERE user_id = $1 AND item_id = $2', [auth.id, bannerId]);
      if (!owned.rows.length) return res.status(403).json({ error: 'No tienes ese banner.' });
    }
    await pool.query('UPDATE users SET banner_id = $2 WHERE id = $1', [auth.id, bannerId]);
    res.json({ success: true, banner: bannerId });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo equipar el banner.' });
  }
});

// Monedas diarias: una vez por día (fecha del servidor)
app.post('/api/shop/daily-claim', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const r = await pool.query(
      `UPDATE users SET coins = coins + $2, daily_claim = CURRENT_DATE
       WHERE id = $1 AND (daily_claim IS NULL OR daily_claim < CURRENT_DATE)
       RETURNING coins`,
      [auth.id, DAILY_COINS]
    );
    if (!r.rows.length) return res.status(409).json({ error: 'Ya reclamaste las monedas de hoy.' });
    res.json({ success: true, coins: r.rows[0].coins, added: DAILY_COINS });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo reclamar.' });
  }
});

// Solicitud de amistad (el usuario que envía se toma de la sesión; el destinatario es un apodo)
app.post('/api/friends/request', friendRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const to = String((req.body || {}).to || '').trim();
  if (!to) return res.status(400).json({ error: 'Falta el destinatario.' });
  if (to.length > 40) return res.status(400).json({ error: 'Destinatario no válido.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const sender = await client.query('SELECT username FROM users WHERE id = $1 LIMIT 1', [auth.id]);
    if (!sender.rows.length) {
      await client.query('ROLLBACK');
      return res.status(401).json({ error: 'La cuenta ya no está disponible.' });
    }
    const requesterName = String(sender.rows[0].username || '').trim();
    if (!requesterName) {
      await client.query('ROLLBACK');
      return res.status(401).json({ error: 'La cuenta no tiene un nombre válido.' });
    }
    const recipient = await client.query(
      'SELECT id, username FROM users WHERE lower(username) = lower($1) ORDER BY id LIMIT 2',
      [to]
    );
    if (!recipient.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'No existe ese jugador.' });
    }
    if (recipient.rows.length !== 1) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ese apodo no identifica una cuenta única.' });
    }
    const target = recipient.rows[0];
    if (Number(target.id) === Number(auth.id)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'No puedes agregarte a ti mismo.' });
    }
    // Serializa solicitudes entre el mismo par de cuentas para evitar duplicados simultáneos.
    const firstId = Math.min(Number(auth.id), Number(target.id));
    const secondId = Math.max(Number(auth.id), Number(target.id));
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [firstId, secondId]);
    const existing = await client.query(
      `SELECT status, from_name, to_name FROM friend_requests
       WHERE (from_user_id = $1 AND to_user_id = $2)
          OR (from_user_id = $2 AND to_user_id = $1)
       ORDER BY created_at DESC LIMIT 1`,
      [auth.id, target.id]
    );
    if (existing.rows.length) {
      const row = existing.rows[0];
      if (row.status === 'aceptada') {
        await client.query('COMMIT');
        return res.json({ success: true, status: 'aceptada' });
      }
      if (row.status === 'enviada') {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: row.from_name.toLowerCase() === String(requesterName).toLowerCase()
          ? 'Ya enviaste una solicitud a ese jugador.'
          : 'Ese jugador ya te envió una solicitud.' });
      }
    }
    await client.query(
      'INSERT INTO friend_requests (from_user_id, to_user_id, from_name, to_name, status) VALUES ($1, $2, $3, $4, \'enviada\')',
      [auth.id, target.id, requesterName, target.username]
    );
    await client.query('COMMIT');
    return res.json({ success: true, status: 'enviada' });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    return res.status(500).json({ error: 'No se pudo enviar la solicitud.' });
  } finally {
    if (client) client.release();
  }
});

// ========================================================
// CLANES (tabla real). Un jugador solo puede estar en un clan.
// ========================================================
const CLAN_KEYS_OK = /^[A-Za-z0-9_ -]{3,40}$/;
const CLAN_TAG_OK = /^[A-Za-z0-9]{2,6}$/;

app.get('/api/clans', async (req, res) => {
  if (!requireDB(res)) return;
  try {
    const r = await pool.query(`
      SELECT c.id, c.name, c.tag, c.level, c.max_members AS max, c.buff, c.description AS desc,
             (SELECT COUNT(*) FROM clan_members m WHERE m.clan_id = c.id)::int AS count,
             COALESCE((SELECT array_agg(u.username ORDER BY u.username) FROM clan_members m JOIN users u ON u.id = m.user_id WHERE m.clan_id = c.id), '{}') AS members
      FROM clans c ORDER BY c.created_at`);
    res.json({ clans: r.rows });
  } catch (err) {
    res.status(500).json({ error: 'No se pudieron cargar los clanes.' });
  }
});

app.post('/api/clans', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const b = req.body || {};
  const name = String(b.name || '').trim();
  const tag = String(b.tag || '').trim().toUpperCase();
  const desc = String(b.desc || '').trim().slice(0, 160);
  if (!CLAN_KEYS_OK.test(name)) return res.status(400).json({ error: 'El nombre del clan debe tener de 3 a 40 caracteres.' });
  if (!CLAN_TAG_OK.test(tag)) return res.status(400).json({ error: 'La etiqueta debe tener de 2 a 6 letras o números.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const inClan = await client.query('SELECT 1 FROM clan_members WHERE user_id = $1', [auth.id]);
    if (inClan.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ya perteneces a un clan. Sal de él primero.' });
    }
    const c = await client.query(
      'INSERT INTO clans (name, tag, leader_id, description) VALUES ($1, $2, $3, $4) RETURNING id',
      [name, tag, auth.id, desc]
    );
    await client.query('INSERT INTO clan_members (user_id, clan_id) VALUES ($1, $2)', [auth.id, c.rows[0].id]);
    await client.query('COMMIT');
    return res.status(201).json({ success: true, id: c.rows[0].id });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    return res.status(err.code === '23505' ? 409 : 500).json({ error: err.code === '23505' ? 'Ese nombre, etiqueta o membresía ya existe.' : 'No se pudo crear el clan.' });
  } finally {
    if (client) client.release();
  }
});

app.post('/api/clans/join', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const clanId = Number((req.body || {}).clanId);
  if (!Number.isSafeInteger(clanId) || clanId <= 0) return res.status(400).json({ error: 'Clan no válido.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    // Bloquear la fila del clan serializa las entradas y evita superar max_members.
    const clan = await client.query('SELECT id, max_members FROM clans WHERE id = $1 FOR UPDATE', [clanId]);
    if (!clan.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'El clan no existe.' });
    }
    const inClan = await client.query('SELECT 1 FROM clan_members WHERE user_id = $1', [auth.id]);
    if (inClan.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ya perteneces a un clan.' });
    }
    const count = await client.query('SELECT COUNT(*)::int AS total FROM clan_members WHERE clan_id = $1', [clanId]);
    if (count.rows[0].total >= clan.rows[0].max_members) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'El clan está lleno.' });
    }
    await client.query('INSERT INTO clan_members (user_id, clan_id) VALUES ($1, $2)', [auth.id, clanId]);
    await client.query('COMMIT');
    return res.json({ success: true, clanId });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    return res.status(err.code === '23505' ? 409 : 500).json({ error: err.code === '23505' ? 'Ya perteneces a un clan.' : 'No se pudo unir al clan.' });
  } finally {
    if (client) client.release();
  }
});

app.post('/api/clans/leave', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const r = await client.query('DELETE FROM clan_members WHERE user_id = $1 RETURNING clan_id', [auth.id]);
    if (!r.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'No perteneces a ningún clan.' });
    }
    // La limpieza ocurre dentro de la misma transacción que la salida.
    await client.query(
      'DELETE FROM clans c WHERE c.id = $1 AND NOT EXISTS (SELECT 1 FROM clan_members m WHERE m.clan_id = c.id)',
      [r.rows[0].clan_id]
    );
    await client.query('COMMIT');
    return res.json({ success: true });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    return res.status(500).json({ error: 'No se pudo salir del clan.' });
  } finally {
    if (client) client.release();
  }
});

app.get('/api/clans/mine', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const r = await pool.query('SELECT c.id, c.name, c.tag, c.level, c.buff, c.description AS desc FROM clan_members m JOIN clans c ON c.id = m.clan_id WHERE m.user_id = $1', [auth.id]);
    res.json({ clan: r.rows[0] || null });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cargar tu clan.' });
  }
});

// ========================================================
// AMIGOS: listar y responder solicitudes
// ========================================================
app.get('/api/friends', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const r = await pool.query(
      `SELECT COALESCE(sender.username, fr.from_name) AS from_name,
              COALESCE(recipient.username, fr.to_name) AS to_name,
              COALESCE(sender.player_id, '') AS from_id,
              COALESCE(recipient.player_id, '') AS to_id,
              fr.status
       FROM friend_requests fr
       LEFT JOIN users sender ON sender.id = fr.from_user_id
       LEFT JOIN users recipient ON recipient.id = fr.to_user_id
       WHERE fr.from_user_id = $1 OR fr.to_user_id = $1
       ORDER BY fr.created_at DESC LIMIT 200`, [auth.id]);
    res.json({ friends: r.rows });
  } catch (err) {
    res.status(500).json({ error: 'No se pudieron cargar los amigos.' });
  }
});

// Eliminar una amistad o solicitud: siempre se resuelve por IDs de cuenta, nunca por nombre ambiguo.
app.post('/api/friends/remove', friendRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const name = String((req.body || {}).name || '').trim();
  if (!name || name.length > 40) return res.status(400).json({ error: 'Jugador no válido.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const target = await client.query(
      'SELECT id FROM users WHERE lower(username) = lower($1) ORDER BY id LIMIT 2',
      [name]
    );
    if (target.rows.length !== 1) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'No se encontró una cuenta única para ese jugador.' });
    }
    const targetId = Number(target.rows[0].id);
    if (!Number.isSafeInteger(targetId) || targetId <= 0 || targetId === Number(auth.id)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'No puedes eliminar esa relación.' });
    }
    const removed = await removeFriendRelation(client, auth.id, targetId);
    await client.query('COMMIT');
    res.json({ success: true, removed: removed.rowCount || 0 });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    res.status(500).json({ error: 'No se pudo eliminar la amistad.' });
  } finally {
    if (client) client.release();
  }
});

app.post('/api/friends/respond', friendRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const from = String((req.body || {}).from || '');
  const accept = !!(req.body || {}).accept;
  try {
    const sender = await pool.query(
      'SELECT id FROM users WHERE lower(username) = lower($1) ORDER BY id LIMIT 2',
      [from]
    );
    if (sender.rows.length !== 1) {
      return res.status(404).json({ error: 'No hay una cuenta única para esa solicitud.' });
    }
    const r = await pool.query(
      `UPDATE friend_requests SET status = $3
       WHERE from_user_id = $1 AND to_user_id = $2 AND status = 'enviada' RETURNING id`,
      [sender.rows[0].id, auth.id, accept ? 'aceptada' : 'rechazada']);
    if (!r.rows.length) return res.status(404).json({ error: 'No hay solicitud pendiente de ese jugador.' });
    res.json({ success: true, status: accept ? 'aceptada' : 'rechazada' });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo responder.' });
  }
});

// ========================================================
// CORREO: 💰 Bolsa de Oro por correos (solo cuentas verificadas)
// ========================================================
app.get('/api/mail', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const u = await pool.query('SELECT gold, verified FROM users WHERE id = $1', [auth.id]);
    if (!u.rows.length) return res.status(404).json({ error: 'Cuenta no encontrada.' });
    const m = await pool.query(
      'SELECT id, subject, gold, claimed FROM mails WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50',
      [auth.id]
    );
    res.json({ gold: u.rows[0].gold | 0, verified: !!u.rows[0].verified, mails: m.rows });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cargar el correo.' });
  }
});

app.post('/api/mail/claim', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const id = Number((req.body || {}).id);
  if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Correo no válido.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    // Reclamo y abono forman una sola operación: nunca marcar como cobrado sin entregar el oro.
    const m = await client.query(
      'UPDATE mails SET claimed = true WHERE id = $1 AND user_id = $2 AND claimed = false RETURNING gold',
      [id, auth.id]
    );
    if (!m.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ese correo ya fue reclamado o no existe.' });
    }
    const added = Number(m.rows[0].gold) || 0;
    const u = await client.query('UPDATE users SET gold = gold + $1 WHERE id = $2 RETURNING gold', [added, auth.id]);
    if (!u.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Cuenta no encontrada.' });
    }
    await client.query('COMMIT');
    return res.json({ success: true, added, gold: u.rows[0].gold });
  } catch (err) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) {}
    }
    return res.status(500).json({ error: 'No se pudo reclamar.' });
  } finally {
    if (client) client.release();
  }
});

// ========================================================
// DATOS DEL JUGADOR (logros y progreso del navegador, solo claves permitidas)
// ========================================================
const USER_DATA_KEYS = new Set(['cloneXit.achv95.v1', 'cloneXit.friends.v1', 'cloneXit.skills.v1', 'cloneXit.profileExtra.v1', 'cloneXit.stash.v1']);

app.get('/api/data/:key', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const key = String(req.params.key || '');
  if (!USER_DATA_KEYS.has(key)) return res.status(400).json({ error: 'Clave no permitida.' });
  try {
    const r = await pool.query('SELECT value, updated_at FROM user_data WHERE user_id = $1 AND data_key = $2', [auth.id, key]);
    res.json({ value: r.rows[0] ? r.rows[0].value : null, updatedAt: r.rows[0] ? r.rows[0].updated_at : null });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cargar.' });
  }
});

app.put('/api/data/:key', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const key = String(req.params.key || '');
  if (!USER_DATA_KEYS.has(key)) return res.status(400).json({ error: 'Clave no permitida.' });
  const value = (req.body || {}).value;
  if (value === undefined) return res.status(400).json({ error: 'Falta el valor.' });
  if (JSON.stringify(value).length > 200000) return res.status(413).json({ error: 'Datos demasiado grandes.' });
  try {
    await pool.query(
      `INSERT INTO user_data (user_id, data_key, value, updated_at) VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
       ON CONFLICT (user_id, data_key) DO UPDATE SET value = EXCLUDED.value, updated_at = CURRENT_TIMESTAMP`,
      [auth.id, key, JSON.stringify(value)]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo guardar.' });
  }
});

app.get('/api/health', (req, res) => {
  const ready = dbReady && !!process.env.DATABASE_URL;
  res.status(ready ? 200 : 503).json({
    status: ready ? 'online' : 'degraded',
    database: ready ? 'ready' : 'unavailable',
    reason: ready ? null : (dbInitError || 'db_not_configured'),
    game: 'Dead Horizon Multiplayer Server',
    time: new Date()
  });
});

// ========================================================
// 5. MULTIJUGADOR POR SALAS (WEBSOCKETS)
//    Cada jugador entra a una sala-mundo. Movimiento, disparos y chat
//    solo llegan a los jugadores de esa sala.
// ========================================================
const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });
const clients = new Map();   // ws -> { id, username, room }
const rooms = new Map();     // code -> { code, host, members: Set<ws>, spectators: Set<ws>, watchers: Set<ws>, started, createdAt }
const MAX_SPECTATORS = 10;
const MAX_ROOM = 8;
const RECONNECT_GRACE_MS = 45_000;
const globalHistory = []; // últimos 50 mensajes del chat global

function roomCode() {
  const chars = PLAYER_ID_ALPHABET;
  let c;
  do {
    c = 'CX-' + Array.from(crypto.randomBytes(4), (x) => chars[x % chars.length]).join('');
  } while (rooms.has(c));
  return c;
}

function sendTo(ws, data) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
}

function roomMembers(room, exclude = null) {
  return Array.from(room.members).filter((w) => w !== exclude).map((w) => clients.get(w)).filter(Boolean);
}

function broadcastRoom(room, data, exclude = null) {
  const payload = JSON.stringify(data);
  for (const w of room.members) {
    if (w !== exclude && w.readyState === WebSocket.OPEN) w.send(payload);
  }
}

function broadcastRoomUpdate(room) {
  const members = roomMembers(room);
  const names = members.map((p) => p.username);
  const hostMe = members.find((p) => p.id === room.host && !p.disconnectedAt);
  broadcastRoom(room, {
    type: 'room_update', code: room.code,
    host: hostMe ? hostMe.username : '',
    hostId: hostMe ? hostMe.id : null,
    players: names,
    state: buildRoomSnapshot(room, clients)
  });
}

function leaveRoom(ws) {
  const me = clients.get(ws);
  if (!me || !me.room) return;
  const room = rooms.get(me.room);
  me.room = null;
  if (!room) return;
  room.members.delete(ws);
  room.spectators.delete(ws);
  room.watchers.delete(ws);
  if (room.members.size === 0) {
    for (const w of Array.from(room.spectators)) {
      const c = clients.get(w);
      if (c) c.spectating = null;
      sendTo(w, { type: 'spectate_ended', reason: 'room_closed' });
    }
    room.spectators.clear();
    rooms.delete(room.code);
  } else {
    room.revision = (Number(room.revision) || 0) + 1;
    updateZombieStream(room);
    room.host = electRoomHost(room, clients, room.host);
    broadcastRoom(room, { type: 'player_left', id: me.id });
    sendSpectators(room, { type: 'player_left', id: me.id });
    broadcastRoomUpdate(room);
  }
}

function roomPlayers(room) {
  return roomMembers(room).map((p) => ({
    id: p.id, username: p.username,
    x: Number.isFinite(p.x) ? p.x : 0,
    y: Number.isFinite(p.y) ? p.y : 0,
    z: Number.isFinite(p.z) ? p.z : 16,
    yaw: Number.isFinite(p.yaw) ? p.yaw : 0,
    action: 'idle',
    health: typeof p.health === 'number' ? p.health : 100,
    connected: !p.disconnectedAt
  }));
}

// ---------- modo espectador ----------
// spectators: cuentas que ven la partida desde fuera (no cuentan como jugadores).
// watchers: quienes necesitan ver los infectados del otro jugador (espectadores y jugadores caídos).
function sendSpectators(room, data) {
  if (!room || !room.spectators || room.spectators.size === 0) return;
  const payload = JSON.stringify(data);
  for (const w of room.spectators) if (w.readyState === WebSocket.OPEN) w.send(payload);
}

function updateZombieStream(room) {
  const on = room.watchers.size > 0;
  if (room._stream === on) return;
  room._stream = on;
  broadcastRoom(room, { type: 'spec_stream', on });
}

function stopSpectating(ws, reason = 'stop', notify = true) {
  const me = clients.get(ws);
  if (!me || !me.spectating) return;
  const room = rooms.get(me.spectating);
  me.spectating = null;
  if (room) {
    room.spectators.delete(ws);
    room.watchers.delete(ws);
    updateZombieStream(room);
  }
  if (notify) sendTo(ws, { type: 'spectate_ended', reason });
}

function joinRoom(ws, room) {
  const me = clients.get(ws);
  if (!me || !room || rooms.get(room.code) !== room) return false;
  // Repetir la entrada a la misma sala no debe borrar la sala si el jugador era el último miembro.
  if (me.room === room.code && room.members.has(ws)) {
    const players = roomPlayers(room);
    const hostMe = roomMembers(room).find((p) => p.id === room.host);
    const snapshot = buildRoomSnapshot(room, clients);
    sendTo(ws, { type: 'room_joined', code: room.code, host: hostMe ? hostMe.username : me.username, hostId: room.host, players: players.map((p) => p.username), selfId: me.id, state: snapshot });
    sendTo(ws, { type: 'init', selfId: me.id, players: players.filter((p) => p.id !== me.id), room: snapshot });
    return true;
  }
  leaveRoom(ws);
  // Si la salida anterior cerró esta misma sala, nunca insertar en una referencia huérfana.
  if (rooms.get(room.code) !== room) return false;
  room.members.add(ws);
  me.room = room.code;
  me.roomJoinedAt = Date.now();
  me.disconnectedAt = null;
  if (!Number.isSafeInteger(room.revision)) room.revision = 0;
  room.revision += 1;
  const players = roomPlayers(room);
  const hostMe = roomMembers(room).find((p) => p.id === room.host);
  const snapshot = buildRoomSnapshot(room, clients);
  sendTo(ws, { type: 'room_joined', code: room.code, host: hostMe ? hostMe.username : me.username, hostId: room.host, players: players.map((p) => p.username), selfId: me.id, state: snapshot });
  sendTo(ws, { type: 'init', selfId: me.id, players: players.filter((p) => p.id !== me.id), room: snapshot });
  const joinedPayload = { type: 'player_joined', player: {
    id: me.id, username: me.username,
    x: Number.isFinite(me.x) ? me.x : 0,
    y: Number.isFinite(me.y) ? me.y : 0,
    z: Number.isFinite(me.z) ? me.z : 16,
    yaw: Number.isFinite(me.yaw) ? me.yaw : 0,
    action: 'idle',
    health: Number.isFinite(me.health) ? Math.max(0, Math.min(100, me.health)) : 100,
    seq: Number.isSafeInteger(me.stateSeq) ? me.stateSeq : 0,
    connected: true
  } };
  broadcastRoom(room, joinedPayload, ws);
  sendSpectators(room, joinedPayload);
  if (room.watchers.size > 0) sendTo(ws, { type: 'spec_stream', on: true });
  broadcastRoomUpdate(room);
  return true;
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  const id = 'p_' + crypto.randomBytes(4).toString('hex');
  clients.set(ws, { id, username: 'Superviviente', room: null, friends: new Set(), x: 0, y: 0, z: 16, yaw: 0 });
  sendTo(ws, { type: 'init', selfId: id, players: [] });

  ws.on('message', async (message) => {
    let msg;
    try { msg = JSON.parse(message); } catch (e) { return; }
    const me = clients.get(ws);
    if (!me) return;
    if (!me.joined && msg.type !== 'join' && msg.type !== 'ping') return;

    if (msg.type === 'join') {
      // Una conexión solo puede fijar su identidad una vez.
      if (me.joined) return;
      const suppliedToken = String(msg.token || '').trim();
      if (suppliedToken) {
        try {
          if (!dbReady) throw new Error('Database unavailable');
          const identity = await resolveSocketIdentity(suppliedToken, {
            verify: (token) => jwt.verify(token, JWT_SECRET),
            findUser: async (accountId) => {
              const result = await pool.query(
                'SELECT id, username FROM users WHERE id = $1 LIMIT 1',
                [accountId]
              );
              return result.rows[0] || null;
            }
          });
          if (clients.get(ws) !== me || ws.readyState !== WebSocket.OPEN) return;
          me.accountId = identity.accountId;
          me.username = identity.username;
          me.authenticated = true;
        } catch (e) {
          sendTo(ws, { type: 'auth_error', error: 'Sesión no válida. Vuelve a iniciar sesión.' });
          ws.close(4001, 'Invalid authentication');
          return;
        }
      } else {
        // Los invitados no pueden elegir el nombre de una cuenta existente.
        me.username = 'Invitado_' + me.id.slice(-6);
        me.authenticated = false;
      }
      me.joined = true;
      me.avatar = String(msg.avatar || me.avatar || '').slice(0, 16);
      const resumed = me.authenticated
        ? rebindDisconnectedSession({ socket: ws, client: me, clients, rooms, now: Date.now() })
        : null;
      sendTo(ws, { type: 'global_history', messages: globalHistory });
      if (resumed && resumed.room) {
        const room = resumed.room;
        const snapshot = buildRoomSnapshot(room, clients);
        const players = roomPlayers(room);
        const hostMe = roomMembers(room).find((p) => p.id === room.host && !p.disconnectedAt);
        sendTo(ws, { type: 'room_joined', code: room.code, host: hostMe ? hostMe.username : '', hostId: room.host, players: players.map((p) => p.username), selfId: me.id, resumed: true, state: snapshot });
        sendTo(ws, { type: 'init', selfId: me.id, players: players.filter((p) => p.id !== me.id), room: snapshot });
        broadcastRoom(room, { type: 'player_reconnected', id: me.id, username: me.username, state: snapshot }, ws);
        broadcastRoomUpdate(room);
      }
      return;
    }

    // ---------- chat global ----------
    if (msg.type === 'global_chat') {
      const text = String(msg.text || '').trim().slice(0, 200);
      if (!text) return;
      const entry = { username: me.username, avatar: me.avatar, text, ts: Date.now() };
      globalHistory.push(entry);
      if (globalHistory.length > 50) globalHistory.shift();
      const payload = JSON.stringify({ type: 'global_chat', ...entry });
      for (const w of clients.keys()) {
        if (w.readyState === WebSocket.OPEN) w.send(payload);
      }
      return;
    }

    // ---------- mensajes privados (guardados; notifican si está conectado) ----------
    if (msg.type === 'dm') {
      if (!me.authenticated || !Number.isSafeInteger(Number(me.accountId))) {
        return sendTo(ws, { type: 'dm_error', error: 'Inicia sesión para enviar mensajes privados.' });
      }
      const to = String(msg.to || '').trim().slice(0, 40);
      const text = String(msg.text || '').trim().slice(0, 300);
      if (!to || !text) return;
      let recipient;
      try {
        const lookup = await pool.query(
          'SELECT id, username FROM users WHERE lower(username) = lower($1) LIMIT 2',
          [to]
        );
        if (lookup.rows.length !== 1) {
          return sendTo(ws, { type: 'dm_error', error: lookup.rows.length ? 'El nombre del destinatario no es único.' : 'No existe ese jugador.' });
        }
        recipient = lookup.rows[0];
        if (Number(recipient.id) === Number(me.accountId)) {
          return sendTo(ws, { type: 'dm_error', error: 'No puedes escribirte a ti mismo.' });
        }
        await pool.query(
          'INSERT INTO direct_messages (from_user_id, to_user_id, from_name, to_name, text) VALUES ($1, $2, $3, $4, $5)',
          [me.accountId, recipient.id, me.username, recipient.username, text]
        );
      } catch (err) {
        return sendTo(ws, { type: 'dm_error', error: 'No se pudo guardar el mensaje.' });
      }
      const entry = { type: 'dm', from: me.username, avatar: me.avatar, to: recipient.username, text, ts: Date.now() };
      let delivered = false;
      for (const [w, c] of clients) {
        if (Number(c.accountId) === Number(recipient.id) && c.authenticated && w.readyState === WebSocket.OPEN) {
          w.send(JSON.stringify(entry));
          delivered = true;
        }
      }
      sendTo(ws, { ...entry, delivered });
      return;
    }

    if (msg.type === 'dm_history') {
      const other = String(msg.with || '').trim().slice(0, 40);
      if (!me.authenticated || !other || !process.env.DATABASE_URL) {
        return sendTo(ws, { type: 'dm_history', with: other, messages: [] });
      }
      try {
        const lookup = await pool.query(
          'SELECT id, username FROM users WHERE lower(username) = lower($1) LIMIT 2',
          [other]
        );
        if (lookup.rows.length !== 1) {
          return sendTo(ws, { type: 'dm_error', error: 'No se encontró una cuenta única para esa conversación.' });
        }
        const otherId = Number(lookup.rows[0].id);
        const r = await pool.query(
          `SELECT from_name, to_name, text, created_at FROM direct_messages
           WHERE (from_user_id = $1 AND to_user_id = $2)
              OR (from_user_id = $2 AND to_user_id = $1)
           ORDER BY created_at DESC LIMIT 50`,
          [me.accountId, otherId]
        );
        sendTo(ws, { type: 'dm_history', with: other, messages: r.rows.reverse().map((x) => ({
          from: x.from_name, to: x.to_name, text: x.text, ts: new Date(x.created_at).getTime()
        })) });
      } catch (err) {
        sendTo(ws, { type: 'dm_error', error: 'No se pudo cargar la conversación.' });
      }
      return;
    }

    if (msg.type === 'room_list') {
      const list = Array.from(rooms.values())
        .filter((r) => r.members.size > 0)
        .map((r) => ({ code: r.code, count: r.members.size, names: roomMembers(r).map((p) => p.username).slice(0, 8) }));
      sendTo(ws, { type: 'room_list', rooms: list });
      return;
    }

    if (msg.type === 'room_create') {
      const room = { code: roomCode(), host: me.id, members: new Set(), spectators: new Set(), watchers: new Set(), started: false, revision: 1, zombies: [], zombieSeq: 0, zombieUpdatedAt: 0, createdAt: Date.now() };
      rooms.set(room.code, room);
      joinRoom(ws, room);
      return;
    }

    if (msg.type === 'room_join') {
      const code = String(msg.code || '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) return sendTo(ws, { type: 'room_error', error: 'Esa sala no existe o ya se cerró.' });
      const admission = checkRoomAdmission(
        Array.from(room.members, (memberWs) => [memberWs, clients.get(memberWs)]),
        { socket: ws, accountId: me.accountId, authenticated: me.authenticated },
        MAX_ROOM
      );
      if (admission.reason === 'duplicate_account') {
        return sendTo(ws, { type: 'room_error', error: 'Esta cuenta ya tiene una sesión dentro de esa sala.' });
      }
      if (admission.reason === 'full') return sendTo(ws, { type: 'room_error', error: 'La sala está llena.' });
      if (!joinRoom(ws, room)) return sendTo(ws, { type: 'room_error', error: 'La sala cambió mientras intentabas entrar. Actualiza la lista.' });
      return;
    }

    if (msg.type === 'room_leave') {
      leaveRoom(ws);
      sendTo(ws, { type: 'room_left' });
      return;
    }

    // ---------- ver la partida de un amigo en vivo ----------
    // Lista de amigos del jugador (solo nombres): sirve para decidir quién puede verle la partida
    if (msg.type === 'set_friends') {
      const names = Array.isArray(msg.names) ? msg.names : [];
      me.friends = new Set(names.slice(0, 300).map((n) => String(n || '').trim().toLowerCase()).filter(Boolean));
      return;
    }

    if (msg.type === 'spectate_friend') {
      const wanted = String(msg.target || '').trim().toLowerCase();
      if (!wanted) return;
      if (!me.authenticated || !Number.isSafeInteger(Number(me.accountId))) {
        return sendTo(ws, { type: 'spectate_error', error: 'Inicia sesión para usar el modo espectador.' });
      }
      if (wanted === me.username.toLowerCase()) return sendTo(ws, { type: 'spectate_error', error: 'No puedes verte a ti mismo.' });
      const matches = [];
      for (const [w, c] of clients) {
        if (w !== ws && c.username.toLowerCase() === wanted && c.room && c.authenticated) matches.push([w, c]);
      }
      if (matches.length !== 1) {
        return sendTo(ws, { type: 'spectate_error', error: matches.length ? 'Hay varias cuentas con ese nombre; no se puede identificar al jugador.' : 'Ese jugador no está en una partida ahora.' });
      }
      const [targetWs, target] = matches[0];
      const troom = rooms.get(target.room);
      if (!troom) return sendTo(ws, { type: 'spectate_error', error: 'Ese jugador no está en una partida ahora.' });
      // La autorización se consulta en la base de datos; no se confía en la lista enviada por el navegador.
      try {
        const friendship = await pool.query(
          `SELECT 1 FROM friend_requests
           WHERE status = 'aceptada'
             AND ((from_user_id = $1 AND to_user_id = $2)
               OR (from_user_id = $2 AND to_user_id = $1))
           LIMIT 1`,
          [target.accountId, me.accountId]
        );
        if (!friendship.rows.length) {
          return sendTo(ws, { type: 'spectate_error', error: 'Solo puedes ver partidas de jugadores que sean tus amigos.' });
        }
        // Revalidar ambos sockets después del await para no adjuntar conexiones cerradas o movidas.
        if (clients.get(ws) !== me || ws.readyState !== WebSocket.OPEN ||
            clients.get(targetWs) !== target || target.room !== troom.code ||
            rooms.get(troom.code) !== troom) return;
      } catch (err) {
        return sendTo(ws, { type: 'spectate_error', error: 'No se pudo verificar la amistad.' });
      }
      if (!troom.started) return sendTo(ws, { type: 'spectate_error', error: 'Su partida todavía no empezó.' });
      if (troom.spectators.size >= MAX_SPECTATORS) return sendTo(ws, { type: 'spectate_error', error: 'Ya hay demasiados espectadores en esa partida.' });
      stopSpectating(ws, 'switch', false);
      leaveRoom(ws);
      troom.spectators.add(ws);
      troom.watchers.add(ws);
      me.spectating = troom.code;
      sendTo(ws, { type: 'spectate_started', code: troom.code, target: target.username, targetId: target.id, players: roomPlayers(troom) });
      sendTo(targetWs, { type: 'spectated_by', username: me.username });
      updateZombieStream(troom);
      return;
    }

    if (msg.type === 'spectate_stop') {
      stopSpectating(ws, 'stop');
      return;
    }

    const room = me.room ? rooms.get(me.room) : null;
    if (!room) return; // sin sala no hay sincronización

    // Solo el anfitrión puede publicar el estado autoritativo de infectados.
    // El servidor valida y conserva la última instantánea para entradas y reconexiones.
    if (msg.type === 'zombie_state') {
      const accepted = acceptHostZombieSnapshot(room, me.id, msg.z, Date.now());
      if (!accepted) return;
      broadcastRoom(room, {
        type: 'zombie_state', hostId: me.id, seq: accepted.seq, z: accepted.zombies
      }, ws);
      return;
    }

    // Un jugador caído pide ver los infectados del compañero al que observa
    if (msg.type === 'spec_watch') {
      if (msg.on) room.watchers.add(ws); else room.watchers.delete(ws);
      updateZombieStream(room);
      return;
    }

    // Instantánea de infectados cercanos (solo se reenvía a quien la pidió)
    if (msg.type === 'spec_zombies') {
      if (!room.watchers.size || !Array.isArray(msg.z)) return;
      const payload = JSON.stringify({ type: 'spec_zombies', id: me.id, z: msg.z.slice(0, 40) });
      for (const w of room.watchers) if (w !== ws && w.readyState === WebSocket.OPEN) w.send(payload);
      return;
    }

    // Iniciar partida: avisa a todos los de la sala (aunque sea un solo jugador)
    if (msg.type === 'room_start') {
      if (room.host !== me.id || me.disconnectedAt) {
        return sendTo(ws, { type: 'room_error', error: 'Solo el anfitrión actual puede iniciar la partida.' });
      }
      room.started = true;
      room.revision = (Number(room.revision) || 0) + 1;
      const state = buildRoomSnapshot(room, clients);
      broadcastRoom(room, { type: 'room_started', code: room.code, by: me.username, members: roomMembers(room).map((p) => p.username), state });
      return;
    }

    if (msg.type === 'move') {
      const coords = [msg.x, msg.y, msg.z, msg.yaw];
      if (!coords.every((v) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 100000)) return;
      me.x = msg.x; me.y = msg.y; me.z = msg.z; me.yaw = msg.yaw;
      me.stateSeq = Number.isSafeInteger(me.stateSeq) ? me.stateSeq + 1 : 1;
      if (typeof msg.health === 'number' && Number.isFinite(msg.health)) me.health = Math.max(0, Math.min(100, msg.health));
      const action = typeof msg.action === 'string' ? msg.action.slice(0, 24) : 'idle';
      const movedPayload = { type: 'player_moved', id: me.id, seq: me.stateSeq, x: me.x, y: me.y, z: me.z, yaw: me.yaw, action, health: me.health };
      broadcastRoom(room, movedPayload, ws);
      sendSpectators(room, movedPayload);
      return;
    }

    if (msg.type === 'shoot') {
      const validVector = (v) => v && typeof v === 'object' &&
        ['x', 'y', 'z'].every((k) => typeof v[k] === 'number' && Number.isFinite(v[k]) && Math.abs(v[k]) <= 100000);
      if (!validVector(msg.origin) || !validVector(msg.direction)) return;
      broadcastRoom(room, {
        type: 'player_shoot', id: me.id, origin: msg.origin,
        direction: msg.direction, weapon: String(msg.weapon || '').slice(0, 40)
      }, ws);
      return;
    }

    // Clanes: chat y aviso de guerra llegan a todos los jugadores conectados
    if (msg.type === 'clan_chat') {
      // solo llega a los miembros del mismo clan (según la base de datos)
      let allowed = new Set();
      try {
        if (process.env.DATABASE_URL && me.accountId) {
          const r = await pool.query(
            `SELECT u.username FROM clan_members m
             JOIN clan_members m2 ON m2.clan_id = m.clan_id
             JOIN users u ON u.id = m2.user_id
             WHERE m.user_id = $1`, [me.accountId]);
          allowed = new Set(r.rows.map((x) => String(x.username).toLowerCase()));
        }
      } catch (e) { /* sin clan */ }
      if (!allowed.size) return;
      const out = JSON.stringify({ ...msg, from: me.username, user: me.username });
      for (const [w, c] of clients) {
        if (w !== ws && w.readyState === WebSocket.OPEN && allowed.has(String(c.username).toLowerCase())) w.send(out);
      }
      return;
    }
    if (msg.type === 'clan_war_start') {
      const out = JSON.stringify({ ...msg, user: me.username });
      for (const w of clients.keys()) if (w !== ws && w.readyState === WebSocket.OPEN) w.send(out);
      return;
    }
    // Logros públicos: se reenvían a la sala
    if (msg.type === 'achievements') {
      const vr = me.room ? rooms.get(me.room) : null;
      if (vr) broadcastRoom(vr, { type: 'achievements', from: me.username, payload: msg.payload }, ws);
      return;
    }

    // Invitaciones de dúo: el servidor valida amistad y presencia en la misma sala.
    if (msg.type === 'duo_invite') {
      const room = me.room ? rooms.get(me.room) : null;
      if (!me.authenticated || !room || !dbReady) {
        sendTo(ws, { type: 'duo_invite_error', error: 'Debes estar conectado a una sala con tu cuenta para invitar.' });
        return;
      }
      const recipient = findUniqueSocketRecipient(
        Array.from(room.members, (memberWs) => [memberWs, clients.get(memberWs)]),
        { sender: ws, targetUsername: String(msg.to || ''), openState: WebSocket.OPEN }
      );
      if (!recipient) {
        sendTo(ws, { type: 'duo_invite_error', error: 'Ese amigo no está conectado en esta sala.' });
        return;
      }
      const [targetWs, target] = recipient;
      if (!target.authenticated || !Number.isSafeInteger(Number(target.accountId))) {
        sendTo(ws, { type: 'duo_invite_error', error: 'El amigo debe entrar con su cuenta.' });
        return;
      }
      try {
        const friendship = await pool.query(
          `SELECT id FROM friend_requests
           WHERE status = 'aceptada'
             AND ((from_user_id = $1 AND to_user_id = $2)
               OR (from_user_id = $2 AND to_user_id = $1))
           LIMIT 1`,
          [me.accountId, target.accountId]
        );
        if (!friendship.rows.length) {
          sendTo(ws, { type: 'duo_invite_error', error: 'Solo puedes invitar a amigos que hayan aceptado tu solicitud.' });
          return;
        }
        if (clients.get(ws) !== me || clients.get(targetWs) !== target ||
            ws.readyState !== WebSocket.OPEN || targetWs.readyState !== WebSocket.OPEN ||
            me.room !== target.room) return;
        sendTo(targetWs, {
          type: 'duo_invite',
          from: me.username,
          to: target.username,
          accepted: !!msg.accepted
        });
      } catch (_) {
        sendTo(ws, { type: 'duo_invite_error', error: 'No se pudo validar la amistad. Inténtalo de nuevo.' });
      }
      return;
    }

    // Chat de voz (WebRTC): solo se reenvía la señalización entre jugadores de la MISMA sala
    if (msg.type === 'rtc_signal') {
      const vroom = me.room ? rooms.get(me.room) : null;
      if (!vroom) return;
      if (JSON.stringify(msg.data || {}).length > 8000) return;
      const recipient = findUniqueSocketRecipient(
        Array.from(vroom.members, (w) => [w, clients.get(w)]),
        {
          sender: ws,
          targetId: String(msg.toId || ''),
          targetUsername: String(msg.to || ''),
          openState: WebSocket.OPEN
        }
      );
      if (!recipient) return;
      const [targetWs] = recipient;
      sendTo(targetWs, { type: 'rtc_signal', from: me.username, fromId: me.id, data: msg.data });
      return;
    }

    // Regalos de inventario: solo el destinatario de esta misma sala los recibe.
    if (msg.type === 'ammo_gift' || msg.type === 'heal_gift') {
      const targetId = typeof msg.targetId === 'string' ? msg.targetId.slice(0, 80) : '';
      const targetWs = Array.from(room.members).find((memberWs) => {
        const member = clients.get(memberWs);
        return member && member.id === targetId && !member.disconnectedAt;
      });
      if (!targetWs || targetWs === ws) return;
      if (msg.type === 'ammo_gift') {
        const ammoType = ['ammo_pistol', 'ammo_rifle'].includes(msg.ammoType) ? msg.ammoType : null;
        const qty = Number(msg.qty);
        const allowedQty = ammoType === 'ammo_pistol' ? 8 : ammoType === 'ammo_rifle' ? 15 : 0;
        if (!ammoType || qty !== allowedQty) return;
        sendTo(targetWs, { type: 'ammo_gift', id: me.id, from: me.username, ammoType, qty });
      } else {
        const hp = Number(msg.hp);
        if (hp !== 30 && hp !== 65) return;
        sendTo(targetWs, { type: 'heal_gift', id: me.id, from: me.username, hp });
      }
      return;
    }

    // Avisos visuales y tácticos: se reenvían al resto de la sala.
    if (['beacon_flare','radar_ping','tactical_ping','team_emote','vehicle_horn','zombie_eliminated'].includes(msg.type)) {
      broadcastRoom(room, { ...msg, id: me.id, username: me.username }, ws);
      return;
    }

    // Revivir compañeros caídos
    if (msg.type === 'set_profile') {
      me.avatar = String(msg.avatar || '').slice(0, 16);
      return;
    }
    if (msg.type === 'revive_downed' || msg.type === 'revive_up') {
      broadcastRoom(room, { type: msg.type, id: me.id, username: me.username, x: Number(msg.x) || 0, z: Number(msg.z) || 0 }, ws);
      return;
    }
    if (msg.type === 'revive_do') {
      const target = roomMembers(room).find((p) => p.username === String(msg.target || ''));
      if (!target) return;
      for (const w of room.members) {
        if (clients.get(w) === target) sendTo(w, { type: 'revive_do', by: me.username });
      }
      broadcastRoom(room, { type: 'revive_up', id: target.id, username: target.username }, ws);
      return;
    }

    if (msg.type === 'chat') {
      const text = String(msg.text || '').trim().slice(0, 120);
      if (!text) return;
      broadcastRoom(room, { type: 'chat_msg', id: me.id, username: me.username, avatar: me.avatar, text });
      return;
    }
  });

  ws.on('close', () => {
    const disconnected = clients.get(ws);
    stopSpectating(ws, 'close', false);
    if (disconnected && disconnected.authenticated && disconnected.room) {
      const room = rooms.get(disconnected.room);
      if (room && room.members.has(ws)) {
        disconnected.disconnectedAt = Date.now();
        room.watchers.delete(ws);
        disconnected.reconnectTimer = setTimeout(() => {
          if (clients.get(ws) !== disconnected || !disconnected.disconnectedAt) return;
          leaveRoom(ws);
          clients.delete(ws);
        }, RECONNECT_GRACE_MS);
        disconnected.reconnectTimer.unref?.();
        room.host = electRoomHost(room, clients, room.host);
        room.revision = (Number(room.revision) || 0) + 1;
        broadcastRoom(room, { type: 'player_disconnected', id: disconnected.id, username: disconnected.username, reconnectWindowMs: RECONNECT_GRACE_MS });
        broadcastRoomUpdate(room);
        return;
      }
    }
    leaveRoom(ws);
    clients.delete(ws);
  });
});

server.listen(port, () => {
  console.log(`Servidor Multijugador y API Dead Horizon activo en puerto ${port}`);
});

          THEN (cloud_saves.save_data #>> '{stats,kills}')::numeric ELSE 0 END,
        CASE WHEN COALESCE(cloud_saves.save_data->>'playTime', '') ~ '^[0-9]+
      RETURNING user_id
    `, [auth.id, slot, serialized, incomingUpdatedAt]);
    if (r.rowCount === 0) {
      const exists = await pool.query('SELECT 1 FROM users WHERE id = $1', [auth.id]);
      if (!exists.rows.length) return res.status(404).json({ error: 'La cuenta ya no existe.' });
      return res.status(409).json({ error: 'Existe una partida más reciente en la nube. Se conservaron esos datos.' });
    }
    res.json({ success: true, message: 'Partida sincronizada en Neon Cloud.' });
  } catch (err) {
    console.error('Error en /api/saves/cloud-save:', err.message);
    res.status(500).json({ error: 'No se pudo guardar en la nube. Intenta de nuevo.' });
  }
});

// Caché en memoria para búsquedas instantáneas (TTL: 45 segundos)
const userSearchCache = new Map();

// Buscar si una cuenta existe por nombre o ID antes de agregarla (optimizado e indexado)
app.get('/api/users/search', async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.json({ found: false });
  const key = q.toLowerCase();
  const cached = userSearchCache.get(key);
  if (cached && Date.now() < cached.exp) {
    res.setHeader('X-Cache', 'HIT');
    return res.json(cached.data);
  }
  if (!process.env.DATABASE_URL) return res.json({ found: true, user: { nick: q, id: null } });
  try {
    const r = await pool.query(
      'SELECT id, username, player_id, created_at FROM users WHERE lower(username) = $1 OR lower(player_id) = $1 LIMIT 1',
      [key]
    );
    let data;
    if (!r.rows.length) {
      data = { found: false };
    } else {
      const u = r.rows[0];
      data = { found: true, user: { nick: u.username, id: u.player_id || ('CX-' + u.id), createdAt: u.created_at } };
    }
    userSearchCache.set(key, { data, exp: Date.now() + 45000 });
    if (userSearchCache.size > 200) {
      const oldest = userSearchCache.keys().next().value;
      userSearchCache.delete(oldest);
    }
    res.setHeader('X-Cache', 'MISS');
    return res.json(data);
  } catch (err) {
    return res.status(500).json({ error: 'Error al buscar usuario.' });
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
// Sincronización acumulativa de estadísticas por partida.
// El bloqueo de fila hace que dos dispositivos puedan fusionar en paralelo sin pisarse.
app.post('/api/saves/match-ledger', saveRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const userId = Number(auth.id);
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    return res.status(401).json({ error: 'La sesión no identifica una cuenta válida.' });
  }

  let incoming;
  try {
    incoming = normalizeMatchLedger(req.body?.ledger);
  } catch (err) {
    return res.status(400).json({ error: err.message || 'El registro de partidas no es válido.' });
  }

  let client;
  let transactionStarted = false;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    transactionStarted = true;
    const emptyLedger = JSON.stringify({ version: 1, legacy: {}, runs: {} });
    const inserted = await client.query(
      "INSERT INTO cloud_saves (user_id, save_slot, save_data) VALUES ($1, 'stats-ledger', $2::jsonb) ON CONFLICT (user_id, save_slot) DO NOTHING RETURNING user_id",
      [userId, emptyLedger]
    );
    const current = await client.query(
      "SELECT save_data FROM cloud_saves WHERE user_id = $1 AND save_slot = 'stats-ledger' FOR UPDATE",
      [userId]
    );
    if (!current.rows.length) throw new Error('No se pudo bloquear el registro de estadísticas.');
    let currentLedger;
    if (inserted.rowCount === 1) {
      // Migración de lectura única: el agregado anterior se conserva como base,
      // y a partir de aquí solo se suman registros de partidas identificadas.
      const legacy = await client.query(
        "SELECT save_data FROM cloud_saves WHERE user_id = $1 AND save_slot = 'stats' LIMIT 1",
        [userId]
      );
      currentLedger = normalizeMatchLedger({
        version: 1,
        legacy: legacy.rows[0]?.save_data?.stats || {},
        runs: {}
      });
    } else {
      currentLedger = normalizeMatchLedger(current.rows[0].save_data);
    }
    const merged = mergeMatchLedgers(currentLedger, incoming);
    await client.query(
      "UPDATE cloud_saves SET save_data = $2::jsonb, updated_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND save_slot = 'stats-ledger'",
      [userId, JSON.stringify(merged)]
    );
    await client.query('COMMIT');
    transactionStarted = false;
    return res.json({ success: true, ledger: merged });
  } catch (err) {
    if (client && transactionStarted) {
      try { await client.query('ROLLBACK'); } catch (_) { /* conservar el error original */ }
    }
    console.error('Error en /api/saves/match-ledger:', err.message);
    if (err instanceof RangeError) {
      return res.status(413).json({ error: err.message || 'El registro combinado supera el tamaño permitido.' });
    }
    return res.status(500).json({ error: 'No se pudieron fusionar las estadísticas.' });
  } finally {
    client?.release();
  }
});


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

app.get('/api/verified', (req, res) => {
  const nicks = String(process.env.VERIFIED_NICKS || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  res.json({ ids: [], nicks });
});

// Disponibilidad de un nombre ("name") o apodo ("nick") para un jugador
app.get('/api/identity/check', async (req, res) => {
  const field = String(req.query.field || '');
  const value = String(req.query.value || '').trim();
  const id = String(req.query.id || '');
  if (!['name', 'nick'].includes(field) || !value) return res.json({ available: false });
  if (!process.env.DATABASE_URL) return res.json({ available: true });
  try {
    const claim = await pool.query(
      'SELECT player_id FROM identity_claims WHERE field = $1 AND lower(value) = lower($2) LIMIT 1',
      [field, value]
    );
    if (claim.rows.length && claim.rows[0].player_id !== id) return res.json({ available: false });
    if (field === 'nick') {
      const acc = await pool.query('SELECT 1 FROM users WHERE lower(username) = lower($1) LIMIT 1', [value]);
      if (acc.rows.length) return res.json({ available: false });
    }
    res.json({ available: true });
  } catch (err) {
    res.status(500).json({ available: false });
  }
});

// Reclama nombre y apodo usando exclusivamente la identidad vinculada a la sesión.
app.post('/api/identity/claim', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;

  const fields = {};
  for (const field of ['name', 'nick']) {
    const value = String((req.body || {})[field] || '').trim();
    if (value.length > 40) return res.status(400).json({ success: false, error: 'Nombre demasiado largo.' });
    if (value) fields[field] = value;
  }
  if (!Object.keys(fields).length) {
    return res.status(400).json({ success: false, error: 'Falta el nombre o apodo.' });
  }

  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const account = await client.query(
      'SELECT player_id FROM users WHERE id = $1 FOR UPDATE',
      [auth.id]
    );
    const playerId = String(account.rows[0]?.player_id || '').trim();
    if (!playerId || !PLAYER_ID_RE.test(playerId)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, error: 'La cuenta no tiene un ID de jugador vinculado.' });
    }

    for (const [field, value] of Object.entries(fields)) {
      const taken = await client.query(
        'SELECT 1 FROM identity_claims WHERE field = $1 AND lower(value) = lower($2) AND player_id <> $3 LIMIT 1',
        [field, value, playerId]
      );
      if (taken.rows.length) {
        await client.query('ROLLBACK');
        return res.status(409).json({ success: false, error: 'Ese nombre o apodo ya está en uso.' });
      }
    }

    await client.query('DELETE FROM identity_claims WHERE player_id = $1', [playerId]);
    for (const [field, value] of Object.entries(fields)) {
      await client.query(
        'INSERT INTO identity_claims (player_id, field, value) VALUES ($1, $2, $3)',
        [playerId, field, value]
      );
    }
    await client.query('COMMIT');
    return res.json({ success: true });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error('Error en /api/identity/claim:', err.message);
    return res.status(500).json({ success: false });
  } finally {
    if (client) client.release();
  }
});

// ========================================================
// TIENDA (monedas y artículos). Los precios viven SOLO en el servidor.
// ========================================================
const SHOP_PRICES = {
  neon: 200, gold: 350, crimson: 250, toxic: 180, void: 400, ice: 180,
  nv_scope: 350
};
const SHOP_BANNERS = new Set(['default', 'neon', 'gold', 'crimson', 'toxic', 'void', 'ice']);
const DAILY_COINS = 100;

async function shopState(userId) {
  const u = await pool.query('SELECT coins, banner_id, daily_claim FROM users WHERE id = $1', [userId]);
  if (!u.rows.length) return null;
  const owned = await pool.query('SELECT item_id FROM shop_owned WHERE user_id = $1', [userId]);
  const today = new Date().toISOString().slice(0, 10);
  const claimed = u.rows[0].daily_claim ? new Date(u.rows[0].daily_claim).toISOString().slice(0, 10) === today : false;
  return {
    coins: u.rows[0].coins ?? 350,
    banner: u.rows[0].banner_id || 'default',
    owned: owned.rows.map((r) => r.item_id),
    dailyClaimedToday: claimed
  };
}

// Estado de la tienda del jugador (monedas, artículos, banner)
app.get('/api/shop/state', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const st = await shopState(auth.id);
    if (!st) return res.status(404).json({ error: 'Cuenta no encontrada.' });
    res.json(st);
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cargar la tienda.' });
  }
});

// Compra un artículo: el precio lo decide el servidor, no el navegador
app.post('/api/shop/buy', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const itemId = String((req.body || {}).itemId || '');
  const price = SHOP_PRICES[itemId];
  if (price === undefined) return res.status(400).json({ error: 'Ese artículo no está en la tienda.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    // Serializa compras de la misma cuenta para impedir doble cobro por solicitudes simultáneas.
    const account = await client.query('SELECT coins FROM users WHERE id = $1 FOR UPDATE', [auth.id]);
    if (!account.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Cuenta no encontrada.' });
    }
    const owned = await client.query('SELECT 1 FROM shop_owned WHERE user_id = $1 AND item_id = $2', [auth.id, itemId]);
    if (owned.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ya tienes este artículo.' });
    }
    if (Number(account.rows[0].coins) < price) {
      await client.query('ROLLBACK');
      return res.status(402).json({ error: 'No tienes suficientes monedas.' });
    }
    const debit = await client.query(
      'UPDATE users SET coins = coins - $2 WHERE id = $1 RETURNING coins',
      [auth.id, price]
    );
    await client.query('INSERT INTO shop_owned (user_id, item_id) VALUES ($1, $2)', [auth.id, itemId]);
    await client.query('COMMIT');
    return res.json({ success: true, coins: debit.rows[0].coins, itemId });
  } catch (err) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) {}
    }
    return res.status(500).json({ error: 'No se pudo completar la compra.' });
  } finally {
    if (client) client.release();
  }
});

// Equipa un banner que ya es tuyo
app.post('/api/shop/equip', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const bannerId = String((req.body || {}).bannerId || 'default');
  if (!SHOP_BANNERS.has(bannerId)) return res.status(400).json({ error: 'Banner no válido.' });
  try {
    if (bannerId !== 'default') {
      const owned = await pool.query('SELECT 1 FROM shop_owned WHERE user_id = $1 AND item_id = $2', [auth.id, bannerId]);
      if (!owned.rows.length) return res.status(403).json({ error: 'No tienes ese banner.' });
    }
    await pool.query('UPDATE users SET banner_id = $2 WHERE id = $1', [auth.id, bannerId]);
    res.json({ success: true, banner: bannerId });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo equipar el banner.' });
  }
});

// Monedas diarias: una vez por día (fecha del servidor)
app.post('/api/shop/daily-claim', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const r = await pool.query(
      `UPDATE users SET coins = coins + $2, daily_claim = CURRENT_DATE
       WHERE id = $1 AND (daily_claim IS NULL OR daily_claim < CURRENT_DATE)
       RETURNING coins`,
      [auth.id, DAILY_COINS]
    );
    if (!r.rows.length) return res.status(409).json({ error: 'Ya reclamaste las monedas de hoy.' });
    res.json({ success: true, coins: r.rows[0].coins, added: DAILY_COINS });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo reclamar.' });
  }
});

// Solicitud de amistad (el usuario que envía se toma de la sesión; el destinatario es un apodo)
app.post('/api/friends/request', friendRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const to = String((req.body || {}).to || '').trim();
  if (!to) return res.status(400).json({ error: 'Falta el destinatario.' });
  if (to.length > 40) return res.status(400).json({ error: 'Destinatario no válido.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const sender = await client.query('SELECT username FROM users WHERE id = $1 LIMIT 1', [auth.id]);
    if (!sender.rows.length) {
      await client.query('ROLLBACK');
      return res.status(401).json({ error: 'La cuenta ya no está disponible.' });
    }
    const requesterName = String(sender.rows[0].username || '').trim();
    if (!requesterName) {
      await client.query('ROLLBACK');
      return res.status(401).json({ error: 'La cuenta no tiene un nombre válido.' });
    }
    const recipient = await client.query(
      'SELECT id, username FROM users WHERE lower(username) = lower($1) ORDER BY id LIMIT 2',
      [to]
    );
    if (!recipient.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'No existe ese jugador.' });
    }
    if (recipient.rows.length !== 1) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ese apodo no identifica una cuenta única.' });
    }
    const target = recipient.rows[0];
    if (Number(target.id) === Number(auth.id)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'No puedes agregarte a ti mismo.' });
    }
    // Serializa solicitudes entre el mismo par de cuentas para evitar duplicados simultáneos.
    const firstId = Math.min(Number(auth.id), Number(target.id));
    const secondId = Math.max(Number(auth.id), Number(target.id));
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [firstId, secondId]);
    const existing = await client.query(
      `SELECT status, from_name, to_name FROM friend_requests
       WHERE (from_user_id = $1 AND to_user_id = $2)
          OR (from_user_id = $2 AND to_user_id = $1)
       ORDER BY created_at DESC LIMIT 1`,
      [auth.id, target.id]
    );
    if (existing.rows.length) {
      const row = existing.rows[0];
      if (row.status === 'aceptada') {
        await client.query('COMMIT');
        return res.json({ success: true, status: 'aceptada' });
      }
      if (row.status === 'enviada') {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: row.from_name.toLowerCase() === String(requesterName).toLowerCase()
          ? 'Ya enviaste una solicitud a ese jugador.'
          : 'Ese jugador ya te envió una solicitud.' });
      }
    }
    await client.query(
      'INSERT INTO friend_requests (from_user_id, to_user_id, from_name, to_name, status) VALUES ($1, $2, $3, $4, \'enviada\')',
      [auth.id, target.id, requesterName, target.username]
    );
    await client.query('COMMIT');
    return res.json({ success: true, status: 'enviada' });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    return res.status(500).json({ error: 'No se pudo enviar la solicitud.' });
  } finally {
    if (client) client.release();
  }
});

// ========================================================
// CLANES (tabla real). Un jugador solo puede estar en un clan.
// ========================================================
const CLAN_KEYS_OK = /^[A-Za-z0-9_ -]{3,40}$/;
const CLAN_TAG_OK = /^[A-Za-z0-9]{2,6}$/;

app.get('/api/clans', async (req, res) => {
  if (!requireDB(res)) return;
  try {
    const r = await pool.query(`
      SELECT c.id, c.name, c.tag, c.level, c.max_members AS max, c.buff, c.description AS desc,
             (SELECT COUNT(*) FROM clan_members m WHERE m.clan_id = c.id)::int AS count,
             COALESCE((SELECT array_agg(u.username ORDER BY u.username) FROM clan_members m JOIN users u ON u.id = m.user_id WHERE m.clan_id = c.id), '{}') AS members
      FROM clans c ORDER BY c.created_at`);
    res.json({ clans: r.rows });
  } catch (err) {
    res.status(500).json({ error: 'No se pudieron cargar los clanes.' });
  }
});

app.post('/api/clans', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const b = req.body || {};
  const name = String(b.name || '').trim();
  const tag = String(b.tag || '').trim().toUpperCase();
  const desc = String(b.desc || '').trim().slice(0, 160);
  if (!CLAN_KEYS_OK.test(name)) return res.status(400).json({ error: 'El nombre del clan debe tener de 3 a 40 caracteres.' });
  if (!CLAN_TAG_OK.test(tag)) return res.status(400).json({ error: 'La etiqueta debe tener de 2 a 6 letras o números.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const inClan = await client.query('SELECT 1 FROM clan_members WHERE user_id = $1', [auth.id]);
    if (inClan.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ya perteneces a un clan. Sal de él primero.' });
    }
    const c = await client.query(
      'INSERT INTO clans (name, tag, leader_id, description) VALUES ($1, $2, $3, $4) RETURNING id',
      [name, tag, auth.id, desc]
    );
    await client.query('INSERT INTO clan_members (user_id, clan_id) VALUES ($1, $2)', [auth.id, c.rows[0].id]);
    await client.query('COMMIT');
    return res.status(201).json({ success: true, id: c.rows[0].id });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    return res.status(err.code === '23505' ? 409 : 500).json({ error: err.code === '23505' ? 'Ese nombre, etiqueta o membresía ya existe.' : 'No se pudo crear el clan.' });
  } finally {
    if (client) client.release();
  }
});

app.post('/api/clans/join', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const clanId = Number((req.body || {}).clanId);
  if (!Number.isSafeInteger(clanId) || clanId <= 0) return res.status(400).json({ error: 'Clan no válido.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    // Bloquear la fila del clan serializa las entradas y evita superar max_members.
    const clan = await client.query('SELECT id, max_members FROM clans WHERE id = $1 FOR UPDATE', [clanId]);
    if (!clan.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'El clan no existe.' });
    }
    const inClan = await client.query('SELECT 1 FROM clan_members WHERE user_id = $1', [auth.id]);
    if (inClan.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ya perteneces a un clan.' });
    }
    const count = await client.query('SELECT COUNT(*)::int AS total FROM clan_members WHERE clan_id = $1', [clanId]);
    if (count.rows[0].total >= clan.rows[0].max_members) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'El clan está lleno.' });
    }
    await client.query('INSERT INTO clan_members (user_id, clan_id) VALUES ($1, $2)', [auth.id, clanId]);
    await client.query('COMMIT');
    return res.json({ success: true, clanId });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    return res.status(err.code === '23505' ? 409 : 500).json({ error: err.code === '23505' ? 'Ya perteneces a un clan.' : 'No se pudo unir al clan.' });
  } finally {
    if (client) client.release();
  }
});

app.post('/api/clans/leave', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const r = await client.query('DELETE FROM clan_members WHERE user_id = $1 RETURNING clan_id', [auth.id]);
    if (!r.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'No perteneces a ningún clan.' });
    }
    // La limpieza ocurre dentro de la misma transacción que la salida.
    await client.query(
      'DELETE FROM clans c WHERE c.id = $1 AND NOT EXISTS (SELECT 1 FROM clan_members m WHERE m.clan_id = c.id)',
      [r.rows[0].clan_id]
    );
    await client.query('COMMIT');
    return res.json({ success: true });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    return res.status(500).json({ error: 'No se pudo salir del clan.' });
  } finally {
    if (client) client.release();
  }
});

app.get('/api/clans/mine', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const r = await pool.query('SELECT c.id, c.name, c.tag, c.level, c.buff, c.description AS desc FROM clan_members m JOIN clans c ON c.id = m.clan_id WHERE m.user_id = $1', [auth.id]);
    res.json({ clan: r.rows[0] || null });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cargar tu clan.' });
  }
});

// ========================================================
// AMIGOS: listar y responder solicitudes
// ========================================================
app.get('/api/friends', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const r = await pool.query(
      `SELECT COALESCE(sender.username, fr.from_name) AS from_name,
              COALESCE(recipient.username, fr.to_name) AS to_name,
              COALESCE(sender.player_id, '') AS from_id,
              COALESCE(recipient.player_id, '') AS to_id,
              fr.status
       FROM friend_requests fr
       LEFT JOIN users sender ON sender.id = fr.from_user_id
       LEFT JOIN users recipient ON recipient.id = fr.to_user_id
       WHERE fr.from_user_id = $1 OR fr.to_user_id = $1
       ORDER BY fr.created_at DESC LIMIT 200`, [auth.id]);
    res.json({ friends: r.rows });
  } catch (err) {
    res.status(500).json({ error: 'No se pudieron cargar los amigos.' });
  }
});

// Eliminar una amistad o solicitud: siempre se resuelve por IDs de cuenta, nunca por nombre ambiguo.
app.post('/api/friends/remove', friendRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const name = String((req.body || {}).name || '').trim();
  if (!name || name.length > 40) return res.status(400).json({ error: 'Jugador no válido.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const target = await client.query(
      'SELECT id FROM users WHERE lower(username) = lower($1) ORDER BY id LIMIT 2',
      [name]
    );
    if (target.rows.length !== 1) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'No se encontró una cuenta única para ese jugador.' });
    }
    const targetId = Number(target.rows[0].id);
    if (!Number.isSafeInteger(targetId) || targetId <= 0 || targetId === Number(auth.id)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'No puedes eliminar esa relación.' });
    }
    const removed = await removeFriendRelation(client, auth.id, targetId);
    await client.query('COMMIT');
    res.json({ success: true, removed: removed.rowCount || 0 });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    res.status(500).json({ error: 'No se pudo eliminar la amistad.' });
  } finally {
    if (client) client.release();
  }
});

app.post('/api/friends/respond', friendRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const from = String((req.body || {}).from || '');
  const accept = !!(req.body || {}).accept;
  try {
    const sender = await pool.query(
      'SELECT id FROM users WHERE lower(username) = lower($1) ORDER BY id LIMIT 2',
      [from]
    );
    if (sender.rows.length !== 1) {
      return res.status(404).json({ error: 'No hay una cuenta única para esa solicitud.' });
    }
    const r = await pool.query(
      `UPDATE friend_requests SET status = $3
       WHERE from_user_id = $1 AND to_user_id = $2 AND status = 'enviada' RETURNING id`,
      [sender.rows[0].id, auth.id, accept ? 'aceptada' : 'rechazada']);
    if (!r.rows.length) return res.status(404).json({ error: 'No hay solicitud pendiente de ese jugador.' });
    res.json({ success: true, status: accept ? 'aceptada' : 'rechazada' });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo responder.' });
  }
});

// ========================================================
// CORREO: 💰 Bolsa de Oro por correos (solo cuentas verificadas)
// ========================================================
app.get('/api/mail', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const u = await pool.query('SELECT gold, verified FROM users WHERE id = $1', [auth.id]);
    if (!u.rows.length) return res.status(404).json({ error: 'Cuenta no encontrada.' });
    const m = await pool.query(
      'SELECT id, subject, gold, claimed FROM mails WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50',
      [auth.id]
    );
    res.json({ gold: u.rows[0].gold | 0, verified: !!u.rows[0].verified, mails: m.rows });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cargar el correo.' });
  }
});

app.post('/api/mail/claim', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const id = Number((req.body || {}).id);
  if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Correo no válido.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    // Reclamo y abono forman una sola operación: nunca marcar como cobrado sin entregar el oro.
    const m = await client.query(
      'UPDATE mails SET claimed = true WHERE id = $1 AND user_id = $2 AND claimed = false RETURNING gold',
      [id, auth.id]
    );
    if (!m.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ese correo ya fue reclamado o no existe.' });
    }
    const added = Number(m.rows[0].gold) || 0;
    const u = await client.query('UPDATE users SET gold = gold + $1 WHERE id = $2 RETURNING gold', [added, auth.id]);
    if (!u.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Cuenta no encontrada.' });
    }
    await client.query('COMMIT');
    return res.json({ success: true, added, gold: u.rows[0].gold });
  } catch (err) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) {}
    }
    return res.status(500).json({ error: 'No se pudo reclamar.' });
  } finally {
    if (client) client.release();
  }
});

// ========================================================
// DATOS DEL JUGADOR (logros y progreso del navegador, solo claves permitidas)
// ========================================================
const USER_DATA_KEYS = new Set(['cloneXit.achv95.v1', 'cloneXit.friends.v1', 'cloneXit.skills.v1', 'cloneXit.profileExtra.v1', 'cloneXit.stash.v1']);

app.get('/api/data/:key', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const key = String(req.params.key || '');
  if (!USER_DATA_KEYS.has(key)) return res.status(400).json({ error: 'Clave no permitida.' });
  try {
    const r = await pool.query('SELECT value, updated_at FROM user_data WHERE user_id = $1 AND data_key = $2', [auth.id, key]);
    res.json({ value: r.rows[0] ? r.rows[0].value : null, updatedAt: r.rows[0] ? r.rows[0].updated_at : null });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cargar.' });
  }
});

app.put('/api/data/:key', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const key = String(req.params.key || '');
  if (!USER_DATA_KEYS.has(key)) return res.status(400).json({ error: 'Clave no permitida.' });
  const value = (req.body || {}).value;
  if (value === undefined) return res.status(400).json({ error: 'Falta el valor.' });
  if (JSON.stringify(value).length > 200000) return res.status(413).json({ error: 'Datos demasiado grandes.' });
  try {
    await pool.query(
      `INSERT INTO user_data (user_id, data_key, value, updated_at) VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
       ON CONFLICT (user_id, data_key) DO UPDATE SET value = EXCLUDED.value, updated_at = CURRENT_TIMESTAMP`,
      [auth.id, key, JSON.stringify(value)]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo guardar.' });
  }
});

app.get('/api/health', (req, res) => {
  const ready = dbReady && !!process.env.DATABASE_URL;
  res.status(ready ? 200 : 503).json({
    status: ready ? 'online' : 'degraded',
    database: ready ? 'ready' : 'unavailable',
    reason: ready ? null : (dbInitError || 'db_not_configured'),
    game: 'Dead Horizon Multiplayer Server',
    time: new Date()
  });
});

// ========================================================
// 5. MULTIJUGADOR POR SALAS (WEBSOCKETS)
//    Cada jugador entra a una sala-mundo. Movimiento, disparos y chat
//    solo llegan a los jugadores de esa sala.
// ========================================================
const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });
const clients = new Map();   // ws -> { id, username, room }
const rooms = new Map();     // code -> { code, host, members: Set<ws>, spectators: Set<ws>, watchers: Set<ws>, started, createdAt }
const MAX_SPECTATORS = 10;
const MAX_ROOM = 8;
const RECONNECT_GRACE_MS = 45_000;
const globalHistory = []; // últimos 50 mensajes del chat global

function roomCode() {
  const chars = PLAYER_ID_ALPHABET;
  let c;
  do {
    c = 'CX-' + Array.from(crypto.randomBytes(4), (x) => chars[x % chars.length]).join('');
  } while (rooms.has(c));
  return c;
}

function sendTo(ws, data) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
}

function roomMembers(room, exclude = null) {
  return Array.from(room.members).filter((w) => w !== exclude).map((w) => clients.get(w)).filter(Boolean);
}

function broadcastRoom(room, data, exclude = null) {
  const payload = JSON.stringify(data);
  for (const w of room.members) {
    if (w !== exclude && w.readyState === WebSocket.OPEN) w.send(payload);
  }
}

function broadcastRoomUpdate(room) {
  const members = roomMembers(room);
  const names = members.map((p) => p.username);
  const hostMe = members.find((p) => p.id === room.host && !p.disconnectedAt);
  broadcastRoom(room, {
    type: 'room_update', code: room.code,
    host: hostMe ? hostMe.username : '',
    hostId: hostMe ? hostMe.id : null,
    players: names,
    state: buildRoomSnapshot(room, clients)
  });
}

function leaveRoom(ws) {
  const me = clients.get(ws);
  if (!me || !me.room) return;
  const room = rooms.get(me.room);
  me.room = null;
  if (!room) return;
  room.members.delete(ws);
  room.spectators.delete(ws);
  room.watchers.delete(ws);
  if (room.members.size === 0) {
    for (const w of Array.from(room.spectators)) {
      const c = clients.get(w);
      if (c) c.spectating = null;
      sendTo(w, { type: 'spectate_ended', reason: 'room_closed' });
    }
    room.spectators.clear();
    rooms.delete(room.code);
  } else {
    room.revision = (Number(room.revision) || 0) + 1;
    updateZombieStream(room);
    room.host = electRoomHost(room, clients, room.host);
    broadcastRoom(room, { type: 'player_left', id: me.id });
    sendSpectators(room, { type: 'player_left', id: me.id });
    broadcastRoomUpdate(room);
  }
}

function roomPlayers(room) {
  return roomMembers(room).map((p) => ({
    id: p.id, username: p.username,
    x: Number.isFinite(p.x) ? p.x : 0,
    y: Number.isFinite(p.y) ? p.y : 0,
    z: Number.isFinite(p.z) ? p.z : 16,
    yaw: Number.isFinite(p.yaw) ? p.yaw : 0,
    action: 'idle',
    health: typeof p.health === 'number' ? p.health : 100,
    connected: !p.disconnectedAt
  }));
}

// ---------- modo espectador ----------
// spectators: cuentas que ven la partida desde fuera (no cuentan como jugadores).
// watchers: quienes necesitan ver los infectados del otro jugador (espectadores y jugadores caídos).
function sendSpectators(room, data) {
  if (!room || !room.spectators || room.spectators.size === 0) return;
  const payload = JSON.stringify(data);
  for (const w of room.spectators) if (w.readyState === WebSocket.OPEN) w.send(payload);
}

function updateZombieStream(room) {
  const on = room.watchers.size > 0;
  if (room._stream === on) return;
  room._stream = on;
  broadcastRoom(room, { type: 'spec_stream', on });
}

function stopSpectating(ws, reason = 'stop', notify = true) {
  const me = clients.get(ws);
  if (!me || !me.spectating) return;
  const room = rooms.get(me.spectating);
  me.spectating = null;
  if (room) {
    room.spectators.delete(ws);
    room.watchers.delete(ws);
    updateZombieStream(room);
  }
  if (notify) sendTo(ws, { type: 'spectate_ended', reason });
}

function joinRoom(ws, room) {
  const me = clients.get(ws);
  if (!me || !room || rooms.get(room.code) !== room) return false;
  // Repetir la entrada a la misma sala no debe borrar la sala si el jugador era el último miembro.
  if (me.room === room.code && room.members.has(ws)) {
    const players = roomPlayers(room);
    const hostMe = roomMembers(room).find((p) => p.id === room.host);
    const snapshot = buildRoomSnapshot(room, clients);
    sendTo(ws, { type: 'room_joined', code: room.code, host: hostMe ? hostMe.username : me.username, hostId: room.host, players: players.map((p) => p.username), selfId: me.id, state: snapshot });
    sendTo(ws, { type: 'init', selfId: me.id, players: players.filter((p) => p.id !== me.id), room: snapshot });
    return true;
  }
  leaveRoom(ws);
  // Si la salida anterior cerró esta misma sala, nunca insertar en una referencia huérfana.
  if (rooms.get(room.code) !== room) return false;
  room.members.add(ws);
  me.room = room.code;
  me.roomJoinedAt = Date.now();
  me.disconnectedAt = null;
  if (!Number.isSafeInteger(room.revision)) room.revision = 0;
  room.revision += 1;
  const players = roomPlayers(room);
  const hostMe = roomMembers(room).find((p) => p.id === room.host);
  const snapshot = buildRoomSnapshot(room, clients);
  sendTo(ws, { type: 'room_joined', code: room.code, host: hostMe ? hostMe.username : me.username, hostId: room.host, players: players.map((p) => p.username), selfId: me.id, state: snapshot });
  sendTo(ws, { type: 'init', selfId: me.id, players: players.filter((p) => p.id !== me.id), room: snapshot });
  const joinedPayload = { type: 'player_joined', player: {
    id: me.id, username: me.username,
    x: Number.isFinite(me.x) ? me.x : 0,
    y: Number.isFinite(me.y) ? me.y : 0,
    z: Number.isFinite(me.z) ? me.z : 16,
    yaw: Number.isFinite(me.yaw) ? me.yaw : 0,
    action: 'idle',
    health: Number.isFinite(me.health) ? Math.max(0, Math.min(100, me.health)) : 100,
    seq: Number.isSafeInteger(me.stateSeq) ? me.stateSeq : 0,
    connected: true
  } };
  broadcastRoom(room, joinedPayload, ws);
  sendSpectators(room, joinedPayload);
  if (room.watchers.size > 0) sendTo(ws, { type: 'spec_stream', on: true });
  broadcastRoomUpdate(room);
  return true;
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  const id = 'p_' + crypto.randomBytes(4).toString('hex');
  clients.set(ws, { id, username: 'Superviviente', room: null, friends: new Set(), x: 0, y: 0, z: 16, yaw: 0 });
  sendTo(ws, { type: 'init', selfId: id, players: [] });

  ws.on('message', async (message) => {
    let msg;
    try { msg = JSON.parse(message); } catch (e) { return; }
    const me = clients.get(ws);
    if (!me) return;
    if (!me.joined && msg.type !== 'join' && msg.type !== 'ping') return;

    if (msg.type === 'join') {
      // Una conexión solo puede fijar su identidad una vez.
      if (me.joined) return;
      const suppliedToken = String(msg.token || '').trim();
      if (suppliedToken) {
        try {
          if (!dbReady) throw new Error('Database unavailable');
          const identity = await resolveSocketIdentity(suppliedToken, {
            verify: (token) => jwt.verify(token, JWT_SECRET),
            findUser: async (accountId) => {
              const result = await pool.query(
                'SELECT id, username FROM users WHERE id = $1 LIMIT 1',
                [accountId]
              );
              return result.rows[0] || null;
            }
          });
          if (clients.get(ws) !== me || ws.readyState !== WebSocket.OPEN) return;
          me.accountId = identity.accountId;
          me.username = identity.username;
          me.authenticated = true;
        } catch (e) {
          sendTo(ws, { type: 'auth_error', error: 'Sesión no válida. Vuelve a iniciar sesión.' });
          ws.close(4001, 'Invalid authentication');
          return;
        }
      } else {
        // Los invitados no pueden elegir el nombre de una cuenta existente.
        me.username = 'Invitado_' + me.id.slice(-6);
        me.authenticated = false;
      }
      me.joined = true;
      me.avatar = String(msg.avatar || me.avatar || '').slice(0, 16);
      const resumed = me.authenticated
        ? rebindDisconnectedSession({ socket: ws, client: me, clients, rooms, now: Date.now() })
        : null;
      sendTo(ws, { type: 'global_history', messages: globalHistory });
      if (resumed && resumed.room) {
        const room = resumed.room;
        const snapshot = buildRoomSnapshot(room, clients);
        const players = roomPlayers(room);
        const hostMe = roomMembers(room).find((p) => p.id === room.host && !p.disconnectedAt);
        sendTo(ws, { type: 'room_joined', code: room.code, host: hostMe ? hostMe.username : '', hostId: room.host, players: players.map((p) => p.username), selfId: me.id, resumed: true, state: snapshot });
        sendTo(ws, { type: 'init', selfId: me.id, players: players.filter((p) => p.id !== me.id), room: snapshot });
        broadcastRoom(room, { type: 'player_reconnected', id: me.id, username: me.username, state: snapshot }, ws);
        broadcastRoomUpdate(room);
      }
      return;
    }

    // ---------- chat global ----------
    if (msg.type === 'global_chat') {
      const text = String(msg.text || '').trim().slice(0, 200);
      if (!text) return;
      const entry = { username: me.username, avatar: me.avatar, text, ts: Date.now() };
      globalHistory.push(entry);
      if (globalHistory.length > 50) globalHistory.shift();
      const payload = JSON.stringify({ type: 'global_chat', ...entry });
      for (const w of clients.keys()) {
        if (w.readyState === WebSocket.OPEN) w.send(payload);
      }
      return;
    }

    // ---------- mensajes privados (guardados; notifican si está conectado) ----------
    if (msg.type === 'dm') {
      if (!me.authenticated || !Number.isSafeInteger(Number(me.accountId))) {
        return sendTo(ws, { type: 'dm_error', error: 'Inicia sesión para enviar mensajes privados.' });
      }
      const to = String(msg.to || '').trim().slice(0, 40);
      const text = String(msg.text || '').trim().slice(0, 300);
      if (!to || !text) return;
      let recipient;
      try {
        const lookup = await pool.query(
          'SELECT id, username FROM users WHERE lower(username) = lower($1) LIMIT 2',
          [to]
        );
        if (lookup.rows.length !== 1) {
          return sendTo(ws, { type: 'dm_error', error: lookup.rows.length ? 'El nombre del destinatario no es único.' : 'No existe ese jugador.' });
        }
        recipient = lookup.rows[0];
        if (Number(recipient.id) === Number(me.accountId)) {
          return sendTo(ws, { type: 'dm_error', error: 'No puedes escribirte a ti mismo.' });
        }
        await pool.query(
          'INSERT INTO direct_messages (from_user_id, to_user_id, from_name, to_name, text) VALUES ($1, $2, $3, $4, $5)',
          [me.accountId, recipient.id, me.username, recipient.username, text]
        );
      } catch (err) {
        return sendTo(ws, { type: 'dm_error', error: 'No se pudo guardar el mensaje.' });
      }
      const entry = { type: 'dm', from: me.username, avatar: me.avatar, to: recipient.username, text, ts: Date.now() };
      let delivered = false;
      for (const [w, c] of clients) {
        if (Number(c.accountId) === Number(recipient.id) && c.authenticated && w.readyState === WebSocket.OPEN) {
          w.send(JSON.stringify(entry));
          delivered = true;
        }
      }
      sendTo(ws, { ...entry, delivered });
      return;
    }

    if (msg.type === 'dm_history') {
      const other = String(msg.with || '').trim().slice(0, 40);
      if (!me.authenticated || !other || !process.env.DATABASE_URL) {
        return sendTo(ws, { type: 'dm_history', with: other, messages: [] });
      }
      try {
        const lookup = await pool.query(
          'SELECT id, username FROM users WHERE lower(username) = lower($1) LIMIT 2',
          [other]
        );
        if (lookup.rows.length !== 1) {
          return sendTo(ws, { type: 'dm_error', error: 'No se encontró una cuenta única para esa conversación.' });
        }
        const otherId = Number(lookup.rows[0].id);
        const r = await pool.query(
          `SELECT from_name, to_name, text, created_at FROM direct_messages
           WHERE (from_user_id = $1 AND to_user_id = $2)
              OR (from_user_id = $2 AND to_user_id = $1)
           ORDER BY created_at DESC LIMIT 50`,
          [me.accountId, otherId]
        );
        sendTo(ws, { type: 'dm_history', with: other, messages: r.rows.reverse().map((x) => ({
          from: x.from_name, to: x.to_name, text: x.text, ts: new Date(x.created_at).getTime()
        })) });
      } catch (err) {
        sendTo(ws, { type: 'dm_error', error: 'No se pudo cargar la conversación.' });
      }
      return;
    }

    if (msg.type === 'room_list') {
      const list = Array.from(rooms.values())
        .filter((r) => r.members.size > 0)
        .map((r) => ({ code: r.code, count: r.members.size, names: roomMembers(r).map((p) => p.username).slice(0, 8) }));
      sendTo(ws, { type: 'room_list', rooms: list });
      return;
    }

    if (msg.type === 'room_create') {
      const room = { code: roomCode(), host: me.id, members: new Set(), spectators: new Set(), watchers: new Set(), started: false, revision: 1, zombies: [], zombieSeq: 0, zombieUpdatedAt: 0, createdAt: Date.now() };
      rooms.set(room.code, room);
      joinRoom(ws, room);
      return;
    }

    if (msg.type === 'room_join') {
      const code = String(msg.code || '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) return sendTo(ws, { type: 'room_error', error: 'Esa sala no existe o ya se cerró.' });
      const admission = checkRoomAdmission(
        Array.from(room.members, (memberWs) => [memberWs, clients.get(memberWs)]),
        { socket: ws, accountId: me.accountId, authenticated: me.authenticated },
        MAX_ROOM
      );
      if (admission.reason === 'duplicate_account') {
        return sendTo(ws, { type: 'room_error', error: 'Esta cuenta ya tiene una sesión dentro de esa sala.' });
      }
      if (admission.reason === 'full') return sendTo(ws, { type: 'room_error', error: 'La sala está llena.' });
      if (!joinRoom(ws, room)) return sendTo(ws, { type: 'room_error', error: 'La sala cambió mientras intentabas entrar. Actualiza la lista.' });
      return;
    }

    if (msg.type === 'room_leave') {
      leaveRoom(ws);
      sendTo(ws, { type: 'room_left' });
      return;
    }

    // ---------- ver la partida de un amigo en vivo ----------
    // Lista de amigos del jugador (solo nombres): sirve para decidir quién puede verle la partida
    if (msg.type === 'set_friends') {
      const names = Array.isArray(msg.names) ? msg.names : [];
      me.friends = new Set(names.slice(0, 300).map((n) => String(n || '').trim().toLowerCase()).filter(Boolean));
      return;
    }

    if (msg.type === 'spectate_friend') {
      const wanted = String(msg.target || '').trim().toLowerCase();
      if (!wanted) return;
      if (!me.authenticated || !Number.isSafeInteger(Number(me.accountId))) {
        return sendTo(ws, { type: 'spectate_error', error: 'Inicia sesión para usar el modo espectador.' });
      }
      if (wanted === me.username.toLowerCase()) return sendTo(ws, { type: 'spectate_error', error: 'No puedes verte a ti mismo.' });
      const matches = [];
      for (const [w, c] of clients) {
        if (w !== ws && c.username.toLowerCase() === wanted && c.room && c.authenticated) matches.push([w, c]);
      }
      if (matches.length !== 1) {
        return sendTo(ws, { type: 'spectate_error', error: matches.length ? 'Hay varias cuentas con ese nombre; no se puede identificar al jugador.' : 'Ese jugador no está en una partida ahora.' });
      }
      const [targetWs, target] = matches[0];
      const troom = rooms.get(target.room);
      if (!troom) return sendTo(ws, { type: 'spectate_error', error: 'Ese jugador no está en una partida ahora.' });
      // La autorización se consulta en la base de datos; no se confía en la lista enviada por el navegador.
      try {
        const friendship = await pool.query(
          `SELECT 1 FROM friend_requests
           WHERE status = 'aceptada'
             AND ((from_user_id = $1 AND to_user_id = $2)
               OR (from_user_id = $2 AND to_user_id = $1))
           LIMIT 1`,
          [target.accountId, me.accountId]
        );
        if (!friendship.rows.length) {
          return sendTo(ws, { type: 'spectate_error', error: 'Solo puedes ver partidas de jugadores que sean tus amigos.' });
        }
        // Revalidar ambos sockets después del await para no adjuntar conexiones cerradas o movidas.
        if (clients.get(ws) !== me || ws.readyState !== WebSocket.OPEN ||
            clients.get(targetWs) !== target || target.room !== troom.code ||
            rooms.get(troom.code) !== troom) return;
      } catch (err) {
        return sendTo(ws, { type: 'spectate_error', error: 'No se pudo verificar la amistad.' });
      }
      if (!troom.started) return sendTo(ws, { type: 'spectate_error', error: 'Su partida todavía no empezó.' });
      if (troom.spectators.size >= MAX_SPECTATORS) return sendTo(ws, { type: 'spectate_error', error: 'Ya hay demasiados espectadores en esa partida.' });
      stopSpectating(ws, 'switch', false);
      leaveRoom(ws);
      troom.spectators.add(ws);
      troom.watchers.add(ws);
      me.spectating = troom.code;
      sendTo(ws, { type: 'spectate_started', code: troom.code, target: target.username, targetId: target.id, players: roomPlayers(troom) });
      sendTo(targetWs, { type: 'spectated_by', username: me.username });
      updateZombieStream(troom);
      return;
    }

    if (msg.type === 'spectate_stop') {
      stopSpectating(ws, 'stop');
      return;
    }

    const room = me.room ? rooms.get(me.room) : null;
    if (!room) return; // sin sala no hay sincronización

    // Solo el anfitrión puede publicar el estado autoritativo de infectados.
    // El servidor valida y conserva la última instantánea para entradas y reconexiones.
    if (msg.type === 'zombie_state') {
      const accepted = acceptHostZombieSnapshot(room, me.id, msg.z, Date.now());
      if (!accepted) return;
      broadcastRoom(room, {
        type: 'zombie_state', hostId: me.id, seq: accepted.seq, z: accepted.zombies
      }, ws);
      return;
    }

    // Un jugador caído pide ver los infectados del compañero al que observa
    if (msg.type === 'spec_watch') {
      if (msg.on) room.watchers.add(ws); else room.watchers.delete(ws);
      updateZombieStream(room);
      return;
    }

    // Instantánea de infectados cercanos (solo se reenvía a quien la pidió)
    if (msg.type === 'spec_zombies') {
      if (!room.watchers.size || !Array.isArray(msg.z)) return;
      const payload = JSON.stringify({ type: 'spec_zombies', id: me.id, z: msg.z.slice(0, 40) });
      for (const w of room.watchers) if (w !== ws && w.readyState === WebSocket.OPEN) w.send(payload);
      return;
    }

    // Iniciar partida: avisa a todos los de la sala (aunque sea un solo jugador)
    if (msg.type === 'room_start') {
      if (room.host !== me.id || me.disconnectedAt) {
        return sendTo(ws, { type: 'room_error', error: 'Solo el anfitrión actual puede iniciar la partida.' });
      }
      room.started = true;
      room.revision = (Number(room.revision) || 0) + 1;
      const state = buildRoomSnapshot(room, clients);
      broadcastRoom(room, { type: 'room_started', code: room.code, by: me.username, members: roomMembers(room).map((p) => p.username), state });
      return;
    }

    if (msg.type === 'move') {
      const coords = [msg.x, msg.y, msg.z, msg.yaw];
      if (!coords.every((v) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 100000)) return;
      me.x = msg.x; me.y = msg.y; me.z = msg.z; me.yaw = msg.yaw;
      me.stateSeq = Number.isSafeInteger(me.stateSeq) ? me.stateSeq + 1 : 1;
      if (typeof msg.health === 'number' && Number.isFinite(msg.health)) me.health = Math.max(0, Math.min(100, msg.health));
      const action = typeof msg.action === 'string' ? msg.action.slice(0, 24) : 'idle';
      const movedPayload = { type: 'player_moved', id: me.id, seq: me.stateSeq, x: me.x, y: me.y, z: me.z, yaw: me.yaw, action, health: me.health };
      broadcastRoom(room, movedPayload, ws);
      sendSpectators(room, movedPayload);
      return;
    }

    if (msg.type === 'shoot') {
      const validVector = (v) => v && typeof v === 'object' &&
        ['x', 'y', 'z'].every((k) => typeof v[k] === 'number' && Number.isFinite(v[k]) && Math.abs(v[k]) <= 100000);
      if (!validVector(msg.origin) || !validVector(msg.direction)) return;
      broadcastRoom(room, {
        type: 'player_shoot', id: me.id, origin: msg.origin,
        direction: msg.direction, weapon: String(msg.weapon || '').slice(0, 40)
      }, ws);
      return;
    }

    // Clanes: chat y aviso de guerra llegan a todos los jugadores conectados
    if (msg.type === 'clan_chat') {
      // solo llega a los miembros del mismo clan (según la base de datos)
      let allowed = new Set();
      try {
        if (process.env.DATABASE_URL && me.accountId) {
          const r = await pool.query(
            `SELECT u.username FROM clan_members m
             JOIN clan_members m2 ON m2.clan_id = m.clan_id
             JOIN users u ON u.id = m2.user_id
             WHERE m.user_id = $1`, [me.accountId]);
          allowed = new Set(r.rows.map((x) => String(x.username).toLowerCase()));
        }
      } catch (e) { /* sin clan */ }
      if (!allowed.size) return;
      const out = JSON.stringify({ ...msg, from: me.username, user: me.username });
      for (const [w, c] of clients) {
        if (w !== ws && w.readyState === WebSocket.OPEN && allowed.has(String(c.username).toLowerCase())) w.send(out);
      }
      return;
    }
    if (msg.type === 'clan_war_start') {
      const out = JSON.stringify({ ...msg, user: me.username });
      for (const w of clients.keys()) if (w !== ws && w.readyState === WebSocket.OPEN) w.send(out);
      return;
    }
    // Logros públicos: se reenvían a la sala
    if (msg.type === 'achievements') {
      const vr = me.room ? rooms.get(me.room) : null;
      if (vr) broadcastRoom(vr, { type: 'achievements', from: me.username, payload: msg.payload }, ws);
      return;
    }

    // Invitaciones de dúo: el servidor valida amistad y presencia en la misma sala.
    if (msg.type === 'duo_invite') {
      const room = me.room ? rooms.get(me.room) : null;
      if (!me.authenticated || !room || !dbReady) {
        sendTo(ws, { type: 'duo_invite_error', error: 'Debes estar conectado a una sala con tu cuenta para invitar.' });
        return;
      }
      const recipient = findUniqueSocketRecipient(
        Array.from(room.members, (memberWs) => [memberWs, clients.get(memberWs)]),
        { sender: ws, targetUsername: String(msg.to || ''), openState: WebSocket.OPEN }
      );
      if (!recipient) {
        sendTo(ws, { type: 'duo_invite_error', error: 'Ese amigo no está conectado en esta sala.' });
        return;
      }
      const [targetWs, target] = recipient;
      if (!target.authenticated || !Number.isSafeInteger(Number(target.accountId))) {
        sendTo(ws, { type: 'duo_invite_error', error: 'El amigo debe entrar con su cuenta.' });
        return;
      }
      try {
        const friendship = await pool.query(
          `SELECT id FROM friend_requests
           WHERE status = 'aceptada'
             AND ((from_user_id = $1 AND to_user_id = $2)
               OR (from_user_id = $2 AND to_user_id = $1))
           LIMIT 1`,
          [me.accountId, target.accountId]
        );
        if (!friendship.rows.length) {
          sendTo(ws, { type: 'duo_invite_error', error: 'Solo puedes invitar a amigos que hayan aceptado tu solicitud.' });
          return;
        }
        if (clients.get(ws) !== me || clients.get(targetWs) !== target ||
            ws.readyState !== WebSocket.OPEN || targetWs.readyState !== WebSocket.OPEN ||
            me.room !== target.room) return;
        sendTo(targetWs, {
          type: 'duo_invite',
          from: me.username,
          to: target.username,
          accepted: !!msg.accepted
        });
      } catch (_) {
        sendTo(ws, { type: 'duo_invite_error', error: 'No se pudo validar la amistad. Inténtalo de nuevo.' });
      }
      return;
    }

    // Chat de voz (WebRTC): solo se reenvía la señalización entre jugadores de la MISMA sala
    if (msg.type === 'rtc_signal') {
      const vroom = me.room ? rooms.get(me.room) : null;
      if (!vroom) return;
      if (JSON.stringify(msg.data || {}).length > 8000) return;
      const recipient = findUniqueSocketRecipient(
        Array.from(vroom.members, (w) => [w, clients.get(w)]),
        {
          sender: ws,
          targetId: String(msg.toId || ''),
          targetUsername: String(msg.to || ''),
          openState: WebSocket.OPEN
        }
      );
      if (!recipient) return;
      const [targetWs] = recipient;
      sendTo(targetWs, { type: 'rtc_signal', from: me.username, fromId: me.id, data: msg.data });
      return;
    }

    // Regalos de inventario: solo el destinatario de esta misma sala los recibe.
    if (msg.type === 'ammo_gift' || msg.type === 'heal_gift') {
      const targetId = typeof msg.targetId === 'string' ? msg.targetId.slice(0, 80) : '';
      const targetWs = Array.from(room.members).find((memberWs) => {
        const member = clients.get(memberWs);
        return member && member.id === targetId && !member.disconnectedAt;
      });
      if (!targetWs || targetWs === ws) return;
      if (msg.type === 'ammo_gift') {
        const ammoType = ['ammo_pistol', 'ammo_rifle'].includes(msg.ammoType) ? msg.ammoType : null;
        const qty = Number(msg.qty);
        const allowedQty = ammoType === 'ammo_pistol' ? 8 : ammoType === 'ammo_rifle' ? 15 : 0;
        if (!ammoType || qty !== allowedQty) return;
        sendTo(targetWs, { type: 'ammo_gift', id: me.id, from: me.username, ammoType, qty });
      } else {
        const hp = Number(msg.hp);
        if (hp !== 30 && hp !== 65) return;
        sendTo(targetWs, { type: 'heal_gift', id: me.id, from: me.username, hp });
      }
      return;
    }

    // Avisos visuales y tácticos: se reenvían al resto de la sala.
    if (['beacon_flare','radar_ping','tactical_ping','team_emote','vehicle_horn','zombie_eliminated'].includes(msg.type)) {
      broadcastRoom(room, { ...msg, id: me.id, username: me.username }, ws);
      return;
    }

    // Revivir compañeros caídos
    if (msg.type === 'set_profile') {
      me.avatar = String(msg.avatar || '').slice(0, 16);
      return;
    }
    if (msg.type === 'revive_downed' || msg.type === 'revive_up') {
      broadcastRoom(room, { type: msg.type, id: me.id, username: me.username, x: Number(msg.x) || 0, z: Number(msg.z) || 0 }, ws);
      return;
    }
    if (msg.type === 'revive_do') {
      const target = roomMembers(room).find((p) => p.username === String(msg.target || ''));
      if (!target) return;
      for (const w of room.members) {
        if (clients.get(w) === target) sendTo(w, { type: 'revive_do', by: me.username });
      }
      broadcastRoom(room, { type: 'revive_up', id: target.id, username: target.username }, ws);
      return;
    }

    if (msg.type === 'chat') {
      const text = String(msg.text || '').trim().slice(0, 120);
      if (!text) return;
      broadcastRoom(room, { type: 'chat_msg', id: me.id, username: me.username, avatar: me.avatar, text });
      return;
    }
  });

  ws.on('close', () => {
    const disconnected = clients.get(ws);
    stopSpectating(ws, 'close', false);
    if (disconnected && disconnected.authenticated && disconnected.room) {
      const room = rooms.get(disconnected.room);
      if (room && room.members.has(ws)) {
        disconnected.disconnectedAt = Date.now();
        room.watchers.delete(ws);
        disconnected.reconnectTimer = setTimeout(() => {
          if (clients.get(ws) !== disconnected || !disconnected.disconnectedAt) return;
          leaveRoom(ws);
          clients.delete(ws);
        }, RECONNECT_GRACE_MS);
        disconnected.reconnectTimer.unref?.();
        room.host = electRoomHost(room, clients, room.host);
        room.revision = (Number(room.revision) || 0) + 1;
        broadcastRoom(room, { type: 'player_disconnected', id: disconnected.id, username: disconnected.username, reconnectWindowMs: RECONNECT_GRACE_MS });
        broadcastRoomUpdate(room);
        return;
      }
    }
    leaveRoom(ws);
    clients.delete(ws);
  });
});

server.listen(port, () => {
  console.log(`Servidor Multijugador y API Dead Horizon activo en puerto ${port}`);
});

          THEN (cloud_saves.save_data->>'playTime')::numeric ELSE 0 END,
        CASE WHEN COALESCE(cloud_saves.save_data #>> '{stats,distance}', '') ~ '^[0-9]+(\\.[0-9]+)?
      RETURNING user_id
    `, [auth.id, slot, serialized, incomingUpdatedAt]);
    if (r.rowCount === 0) {
      const exists = await pool.query('SELECT 1 FROM users WHERE id = $1', [auth.id]);
      if (!exists.rows.length) return res.status(404).json({ error: 'La cuenta ya no existe.' });
      return res.status(409).json({ error: 'Existe una partida más reciente en la nube. Se conservaron esos datos.' });
    }
    res.json({ success: true, message: 'Partida sincronizada en Neon Cloud.' });
  } catch (err) {
    console.error('Error en /api/saves/cloud-save:', err.message);
    res.status(500).json({ error: 'No se pudo guardar en la nube. Intenta de nuevo.' });
  }
});

// Caché en memoria para búsquedas instantáneas (TTL: 45 segundos)
const userSearchCache = new Map();

// Buscar si una cuenta existe por nombre o ID antes de agregarla (optimizado e indexado)
app.get('/api/users/search', async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.json({ found: false });
  const key = q.toLowerCase();
  const cached = userSearchCache.get(key);
  if (cached && Date.now() < cached.exp) {
    res.setHeader('X-Cache', 'HIT');
    return res.json(cached.data);
  }
  if (!process.env.DATABASE_URL) return res.json({ found: true, user: { nick: q, id: null } });
  try {
    const r = await pool.query(
      'SELECT id, username, player_id, created_at FROM users WHERE lower(username) = $1 OR lower(player_id) = $1 LIMIT 1',
      [key]
    );
    let data;
    if (!r.rows.length) {
      data = { found: false };
    } else {
      const u = r.rows[0];
      data = { found: true, user: { nick: u.username, id: u.player_id || ('CX-' + u.id), createdAt: u.created_at } };
    }
    userSearchCache.set(key, { data, exp: Date.now() + 45000 });
    if (userSearchCache.size > 200) {
      const oldest = userSearchCache.keys().next().value;
      userSearchCache.delete(oldest);
    }
    res.setHeader('X-Cache', 'MISS');
    return res.json(data);
  } catch (err) {
    return res.status(500).json({ error: 'Error al buscar usuario.' });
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
// Sincronización acumulativa de estadísticas por partida.
// El bloqueo de fila hace que dos dispositivos puedan fusionar en paralelo sin pisarse.
app.post('/api/saves/match-ledger', saveRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const userId = Number(auth.id);
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    return res.status(401).json({ error: 'La sesión no identifica una cuenta válida.' });
  }

  let incoming;
  try {
    incoming = normalizeMatchLedger(req.body?.ledger);
  } catch (err) {
    return res.status(400).json({ error: err.message || 'El registro de partidas no es válido.' });
  }

  let client;
  let transactionStarted = false;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    transactionStarted = true;
    const emptyLedger = JSON.stringify({ version: 1, legacy: {}, runs: {} });
    const inserted = await client.query(
      "INSERT INTO cloud_saves (user_id, save_slot, save_data) VALUES ($1, 'stats-ledger', $2::jsonb) ON CONFLICT (user_id, save_slot) DO NOTHING RETURNING user_id",
      [userId, emptyLedger]
    );
    const current = await client.query(
      "SELECT save_data FROM cloud_saves WHERE user_id = $1 AND save_slot = 'stats-ledger' FOR UPDATE",
      [userId]
    );
    if (!current.rows.length) throw new Error('No se pudo bloquear el registro de estadísticas.');
    let currentLedger;
    if (inserted.rowCount === 1) {
      // Migración de lectura única: el agregado anterior se conserva como base,
      // y a partir de aquí solo se suman registros de partidas identificadas.
      const legacy = await client.query(
        "SELECT save_data FROM cloud_saves WHERE user_id = $1 AND save_slot = 'stats' LIMIT 1",
        [userId]
      );
      currentLedger = normalizeMatchLedger({
        version: 1,
        legacy: legacy.rows[0]?.save_data?.stats || {},
        runs: {}
      });
    } else {
      currentLedger = normalizeMatchLedger(current.rows[0].save_data);
    }
    const merged = mergeMatchLedgers(currentLedger, incoming);
    await client.query(
      "UPDATE cloud_saves SET save_data = $2::jsonb, updated_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND save_slot = 'stats-ledger'",
      [userId, JSON.stringify(merged)]
    );
    await client.query('COMMIT');
    transactionStarted = false;
    return res.json({ success: true, ledger: merged });
  } catch (err) {
    if (client && transactionStarted) {
      try { await client.query('ROLLBACK'); } catch (_) { /* conservar el error original */ }
    }
    console.error('Error en /api/saves/match-ledger:', err.message);
    if (err instanceof RangeError) {
      return res.status(413).json({ error: err.message || 'El registro combinado supera el tamaño permitido.' });
    }
    return res.status(500).json({ error: 'No se pudieron fusionar las estadísticas.' });
  } finally {
    client?.release();
  }
});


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

app.get('/api/verified', (req, res) => {
  const nicks = String(process.env.VERIFIED_NICKS || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  res.json({ ids: [], nicks });
});

// Disponibilidad de un nombre ("name") o apodo ("nick") para un jugador
app.get('/api/identity/check', async (req, res) => {
  const field = String(req.query.field || '');
  const value = String(req.query.value || '').trim();
  const id = String(req.query.id || '');
  if (!['name', 'nick'].includes(field) || !value) return res.json({ available: false });
  if (!process.env.DATABASE_URL) return res.json({ available: true });
  try {
    const claim = await pool.query(
      'SELECT player_id FROM identity_claims WHERE field = $1 AND lower(value) = lower($2) LIMIT 1',
      [field, value]
    );
    if (claim.rows.length && claim.rows[0].player_id !== id) return res.json({ available: false });
    if (field === 'nick') {
      const acc = await pool.query('SELECT 1 FROM users WHERE lower(username) = lower($1) LIMIT 1', [value]);
      if (acc.rows.length) return res.json({ available: false });
    }
    res.json({ available: true });
  } catch (err) {
    res.status(500).json({ available: false });
  }
});

// Reclama nombre y apodo usando exclusivamente la identidad vinculada a la sesión.
app.post('/api/identity/claim', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;

  const fields = {};
  for (const field of ['name', 'nick']) {
    const value = String((req.body || {})[field] || '').trim();
    if (value.length > 40) return res.status(400).json({ success: false, error: 'Nombre demasiado largo.' });
    if (value) fields[field] = value;
  }
  if (!Object.keys(fields).length) {
    return res.status(400).json({ success: false, error: 'Falta el nombre o apodo.' });
  }

  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const account = await client.query(
      'SELECT player_id FROM users WHERE id = $1 FOR UPDATE',
      [auth.id]
    );
    const playerId = String(account.rows[0]?.player_id || '').trim();
    if (!playerId || !PLAYER_ID_RE.test(playerId)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, error: 'La cuenta no tiene un ID de jugador vinculado.' });
    }

    for (const [field, value] of Object.entries(fields)) {
      const taken = await client.query(
        'SELECT 1 FROM identity_claims WHERE field = $1 AND lower(value) = lower($2) AND player_id <> $3 LIMIT 1',
        [field, value, playerId]
      );
      if (taken.rows.length) {
        await client.query('ROLLBACK');
        return res.status(409).json({ success: false, error: 'Ese nombre o apodo ya está en uso.' });
      }
    }

    await client.query('DELETE FROM identity_claims WHERE player_id = $1', [playerId]);
    for (const [field, value] of Object.entries(fields)) {
      await client.query(
        'INSERT INTO identity_claims (player_id, field, value) VALUES ($1, $2, $3)',
        [playerId, field, value]
      );
    }
    await client.query('COMMIT');
    return res.json({ success: true });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error('Error en /api/identity/claim:', err.message);
    return res.status(500).json({ success: false });
  } finally {
    if (client) client.release();
  }
});

// ========================================================
// TIENDA (monedas y artículos). Los precios viven SOLO en el servidor.
// ========================================================
const SHOP_PRICES = {
  neon: 200, gold: 350, crimson: 250, toxic: 180, void: 400, ice: 180,
  nv_scope: 350
};
const SHOP_BANNERS = new Set(['default', 'neon', 'gold', 'crimson', 'toxic', 'void', 'ice']);
const DAILY_COINS = 100;

async function shopState(userId) {
  const u = await pool.query('SELECT coins, banner_id, daily_claim FROM users WHERE id = $1', [userId]);
  if (!u.rows.length) return null;
  const owned = await pool.query('SELECT item_id FROM shop_owned WHERE user_id = $1', [userId]);
  const today = new Date().toISOString().slice(0, 10);
  const claimed = u.rows[0].daily_claim ? new Date(u.rows[0].daily_claim).toISOString().slice(0, 10) === today : false;
  return {
    coins: u.rows[0].coins ?? 350,
    banner: u.rows[0].banner_id || 'default',
    owned: owned.rows.map((r) => r.item_id),
    dailyClaimedToday: claimed
  };
}

// Estado de la tienda del jugador (monedas, artículos, banner)
app.get('/api/shop/state', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const st = await shopState(auth.id);
    if (!st) return res.status(404).json({ error: 'Cuenta no encontrada.' });
    res.json(st);
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cargar la tienda.' });
  }
});

// Compra un artículo: el precio lo decide el servidor, no el navegador
app.post('/api/shop/buy', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const itemId = String((req.body || {}).itemId || '');
  const price = SHOP_PRICES[itemId];
  if (price === undefined) return res.status(400).json({ error: 'Ese artículo no está en la tienda.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    // Serializa compras de la misma cuenta para impedir doble cobro por solicitudes simultáneas.
    const account = await client.query('SELECT coins FROM users WHERE id = $1 FOR UPDATE', [auth.id]);
    if (!account.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Cuenta no encontrada.' });
    }
    const owned = await client.query('SELECT 1 FROM shop_owned WHERE user_id = $1 AND item_id = $2', [auth.id, itemId]);
    if (owned.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ya tienes este artículo.' });
    }
    if (Number(account.rows[0].coins) < price) {
      await client.query('ROLLBACK');
      return res.status(402).json({ error: 'No tienes suficientes monedas.' });
    }
    const debit = await client.query(
      'UPDATE users SET coins = coins - $2 WHERE id = $1 RETURNING coins',
      [auth.id, price]
    );
    await client.query('INSERT INTO shop_owned (user_id, item_id) VALUES ($1, $2)', [auth.id, itemId]);
    await client.query('COMMIT');
    return res.json({ success: true, coins: debit.rows[0].coins, itemId });
  } catch (err) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) {}
    }
    return res.status(500).json({ error: 'No se pudo completar la compra.' });
  } finally {
    if (client) client.release();
  }
});

// Equipa un banner que ya es tuyo
app.post('/api/shop/equip', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const bannerId = String((req.body || {}).bannerId || 'default');
  if (!SHOP_BANNERS.has(bannerId)) return res.status(400).json({ error: 'Banner no válido.' });
  try {
    if (bannerId !== 'default') {
      const owned = await pool.query('SELECT 1 FROM shop_owned WHERE user_id = $1 AND item_id = $2', [auth.id, bannerId]);
      if (!owned.rows.length) return res.status(403).json({ error: 'No tienes ese banner.' });
    }
    await pool.query('UPDATE users SET banner_id = $2 WHERE id = $1', [auth.id, bannerId]);
    res.json({ success: true, banner: bannerId });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo equipar el banner.' });
  }
});

// Monedas diarias: una vez por día (fecha del servidor)
app.post('/api/shop/daily-claim', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const r = await pool.query(
      `UPDATE users SET coins = coins + $2, daily_claim = CURRENT_DATE
       WHERE id = $1 AND (daily_claim IS NULL OR daily_claim < CURRENT_DATE)
       RETURNING coins`,
      [auth.id, DAILY_COINS]
    );
    if (!r.rows.length) return res.status(409).json({ error: 'Ya reclamaste las monedas de hoy.' });
    res.json({ success: true, coins: r.rows[0].coins, added: DAILY_COINS });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo reclamar.' });
  }
});

// Solicitud de amistad (el usuario que envía se toma de la sesión; el destinatario es un apodo)
app.post('/api/friends/request', friendRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const to = String((req.body || {}).to || '').trim();
  if (!to) return res.status(400).json({ error: 'Falta el destinatario.' });
  if (to.length > 40) return res.status(400).json({ error: 'Destinatario no válido.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const sender = await client.query('SELECT username FROM users WHERE id = $1 LIMIT 1', [auth.id]);
    if (!sender.rows.length) {
      await client.query('ROLLBACK');
      return res.status(401).json({ error: 'La cuenta ya no está disponible.' });
    }
    const requesterName = String(sender.rows[0].username || '').trim();
    if (!requesterName) {
      await client.query('ROLLBACK');
      return res.status(401).json({ error: 'La cuenta no tiene un nombre válido.' });
    }
    const recipient = await client.query(
      'SELECT id, username FROM users WHERE lower(username) = lower($1) ORDER BY id LIMIT 2',
      [to]
    );
    if (!recipient.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'No existe ese jugador.' });
    }
    if (recipient.rows.length !== 1) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ese apodo no identifica una cuenta única.' });
    }
    const target = recipient.rows[0];
    if (Number(target.id) === Number(auth.id)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'No puedes agregarte a ti mismo.' });
    }
    // Serializa solicitudes entre el mismo par de cuentas para evitar duplicados simultáneos.
    const firstId = Math.min(Number(auth.id), Number(target.id));
    const secondId = Math.max(Number(auth.id), Number(target.id));
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [firstId, secondId]);
    const existing = await client.query(
      `SELECT status, from_name, to_name FROM friend_requests
       WHERE (from_user_id = $1 AND to_user_id = $2)
          OR (from_user_id = $2 AND to_user_id = $1)
       ORDER BY created_at DESC LIMIT 1`,
      [auth.id, target.id]
    );
    if (existing.rows.length) {
      const row = existing.rows[0];
      if (row.status === 'aceptada') {
        await client.query('COMMIT');
        return res.json({ success: true, status: 'aceptada' });
      }
      if (row.status === 'enviada') {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: row.from_name.toLowerCase() === String(requesterName).toLowerCase()
          ? 'Ya enviaste una solicitud a ese jugador.'
          : 'Ese jugador ya te envió una solicitud.' });
      }
    }
    await client.query(
      'INSERT INTO friend_requests (from_user_id, to_user_id, from_name, to_name, status) VALUES ($1, $2, $3, $4, \'enviada\')',
      [auth.id, target.id, requesterName, target.username]
    );
    await client.query('COMMIT');
    return res.json({ success: true, status: 'enviada' });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    return res.status(500).json({ error: 'No se pudo enviar la solicitud.' });
  } finally {
    if (client) client.release();
  }
});

// ========================================================
// CLANES (tabla real). Un jugador solo puede estar en un clan.
// ========================================================
const CLAN_KEYS_OK = /^[A-Za-z0-9_ -]{3,40}$/;
const CLAN_TAG_OK = /^[A-Za-z0-9]{2,6}$/;

app.get('/api/clans', async (req, res) => {
  if (!requireDB(res)) return;
  try {
    const r = await pool.query(`
      SELECT c.id, c.name, c.tag, c.level, c.max_members AS max, c.buff, c.description AS desc,
             (SELECT COUNT(*) FROM clan_members m WHERE m.clan_id = c.id)::int AS count,
             COALESCE((SELECT array_agg(u.username ORDER BY u.username) FROM clan_members m JOIN users u ON u.id = m.user_id WHERE m.clan_id = c.id), '{}') AS members
      FROM clans c ORDER BY c.created_at`);
    res.json({ clans: r.rows });
  } catch (err) {
    res.status(500).json({ error: 'No se pudieron cargar los clanes.' });
  }
});

app.post('/api/clans', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const b = req.body || {};
  const name = String(b.name || '').trim();
  const tag = String(b.tag || '').trim().toUpperCase();
  const desc = String(b.desc || '').trim().slice(0, 160);
  if (!CLAN_KEYS_OK.test(name)) return res.status(400).json({ error: 'El nombre del clan debe tener de 3 a 40 caracteres.' });
  if (!CLAN_TAG_OK.test(tag)) return res.status(400).json({ error: 'La etiqueta debe tener de 2 a 6 letras o números.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const inClan = await client.query('SELECT 1 FROM clan_members WHERE user_id = $1', [auth.id]);
    if (inClan.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ya perteneces a un clan. Sal de él primero.' });
    }
    const c = await client.query(
      'INSERT INTO clans (name, tag, leader_id, description) VALUES ($1, $2, $3, $4) RETURNING id',
      [name, tag, auth.id, desc]
    );
    await client.query('INSERT INTO clan_members (user_id, clan_id) VALUES ($1, $2)', [auth.id, c.rows[0].id]);
    await client.query('COMMIT');
    return res.status(201).json({ success: true, id: c.rows[0].id });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    return res.status(err.code === '23505' ? 409 : 500).json({ error: err.code === '23505' ? 'Ese nombre, etiqueta o membresía ya existe.' : 'No se pudo crear el clan.' });
  } finally {
    if (client) client.release();
  }
});

app.post('/api/clans/join', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const clanId = Number((req.body || {}).clanId);
  if (!Number.isSafeInteger(clanId) || clanId <= 0) return res.status(400).json({ error: 'Clan no válido.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    // Bloquear la fila del clan serializa las entradas y evita superar max_members.
    const clan = await client.query('SELECT id, max_members FROM clans WHERE id = $1 FOR UPDATE', [clanId]);
    if (!clan.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'El clan no existe.' });
    }
    const inClan = await client.query('SELECT 1 FROM clan_members WHERE user_id = $1', [auth.id]);
    if (inClan.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ya perteneces a un clan.' });
    }
    const count = await client.query('SELECT COUNT(*)::int AS total FROM clan_members WHERE clan_id = $1', [clanId]);
    if (count.rows[0].total >= clan.rows[0].max_members) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'El clan está lleno.' });
    }
    await client.query('INSERT INTO clan_members (user_id, clan_id) VALUES ($1, $2)', [auth.id, clanId]);
    await client.query('COMMIT');
    return res.json({ success: true, clanId });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    return res.status(err.code === '23505' ? 409 : 500).json({ error: err.code === '23505' ? 'Ya perteneces a un clan.' : 'No se pudo unir al clan.' });
  } finally {
    if (client) client.release();
  }
});

app.post('/api/clans/leave', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const r = await client.query('DELETE FROM clan_members WHERE user_id = $1 RETURNING clan_id', [auth.id]);
    if (!r.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'No perteneces a ningún clan.' });
    }
    // La limpieza ocurre dentro de la misma transacción que la salida.
    await client.query(
      'DELETE FROM clans c WHERE c.id = $1 AND NOT EXISTS (SELECT 1 FROM clan_members m WHERE m.clan_id = c.id)',
      [r.rows[0].clan_id]
    );
    await client.query('COMMIT');
    return res.json({ success: true });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    return res.status(500).json({ error: 'No se pudo salir del clan.' });
  } finally {
    if (client) client.release();
  }
});

app.get('/api/clans/mine', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const r = await pool.query('SELECT c.id, c.name, c.tag, c.level, c.buff, c.description AS desc FROM clan_members m JOIN clans c ON c.id = m.clan_id WHERE m.user_id = $1', [auth.id]);
    res.json({ clan: r.rows[0] || null });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cargar tu clan.' });
  }
});

// ========================================================
// AMIGOS: listar y responder solicitudes
// ========================================================
app.get('/api/friends', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const r = await pool.query(
      `SELECT COALESCE(sender.username, fr.from_name) AS from_name,
              COALESCE(recipient.username, fr.to_name) AS to_name,
              COALESCE(sender.player_id, '') AS from_id,
              COALESCE(recipient.player_id, '') AS to_id,
              fr.status
       FROM friend_requests fr
       LEFT JOIN users sender ON sender.id = fr.from_user_id
       LEFT JOIN users recipient ON recipient.id = fr.to_user_id
       WHERE fr.from_user_id = $1 OR fr.to_user_id = $1
       ORDER BY fr.created_at DESC LIMIT 200`, [auth.id]);
    res.json({ friends: r.rows });
  } catch (err) {
    res.status(500).json({ error: 'No se pudieron cargar los amigos.' });
  }
});

// Eliminar una amistad o solicitud: siempre se resuelve por IDs de cuenta, nunca por nombre ambiguo.
app.post('/api/friends/remove', friendRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const name = String((req.body || {}).name || '').trim();
  if (!name || name.length > 40) return res.status(400).json({ error: 'Jugador no válido.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const target = await client.query(
      'SELECT id FROM users WHERE lower(username) = lower($1) ORDER BY id LIMIT 2',
      [name]
    );
    if (target.rows.length !== 1) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'No se encontró una cuenta única para ese jugador.' });
    }
    const targetId = Number(target.rows[0].id);
    if (!Number.isSafeInteger(targetId) || targetId <= 0 || targetId === Number(auth.id)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'No puedes eliminar esa relación.' });
    }
    const removed = await removeFriendRelation(client, auth.id, targetId);
    await client.query('COMMIT');
    res.json({ success: true, removed: removed.rowCount || 0 });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    res.status(500).json({ error: 'No se pudo eliminar la amistad.' });
  } finally {
    if (client) client.release();
  }
});

app.post('/api/friends/respond', friendRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const from = String((req.body || {}).from || '');
  const accept = !!(req.body || {}).accept;
  try {
    const sender = await pool.query(
      'SELECT id FROM users WHERE lower(username) = lower($1) ORDER BY id LIMIT 2',
      [from]
    );
    if (sender.rows.length !== 1) {
      return res.status(404).json({ error: 'No hay una cuenta única para esa solicitud.' });
    }
    const r = await pool.query(
      `UPDATE friend_requests SET status = $3
       WHERE from_user_id = $1 AND to_user_id = $2 AND status = 'enviada' RETURNING id`,
      [sender.rows[0].id, auth.id, accept ? 'aceptada' : 'rechazada']);
    if (!r.rows.length) return res.status(404).json({ error: 'No hay solicitud pendiente de ese jugador.' });
    res.json({ success: true, status: accept ? 'aceptada' : 'rechazada' });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo responder.' });
  }
});

// ========================================================
// CORREO: 💰 Bolsa de Oro por correos (solo cuentas verificadas)
// ========================================================
app.get('/api/mail', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const u = await pool.query('SELECT gold, verified FROM users WHERE id = $1', [auth.id]);
    if (!u.rows.length) return res.status(404).json({ error: 'Cuenta no encontrada.' });
    const m = await pool.query(
      'SELECT id, subject, gold, claimed FROM mails WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50',
      [auth.id]
    );
    res.json({ gold: u.rows[0].gold | 0, verified: !!u.rows[0].verified, mails: m.rows });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cargar el correo.' });
  }
});

app.post('/api/mail/claim', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const id = Number((req.body || {}).id);
  if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Correo no válido.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    // Reclamo y abono forman una sola operación: nunca marcar como cobrado sin entregar el oro.
    const m = await client.query(
      'UPDATE mails SET claimed = true WHERE id = $1 AND user_id = $2 AND claimed = false RETURNING gold',
      [id, auth.id]
    );
    if (!m.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ese correo ya fue reclamado o no existe.' });
    }
    const added = Number(m.rows[0].gold) || 0;
    const u = await client.query('UPDATE users SET gold = gold + $1 WHERE id = $2 RETURNING gold', [added, auth.id]);
    if (!u.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Cuenta no encontrada.' });
    }
    await client.query('COMMIT');
    return res.json({ success: true, added, gold: u.rows[0].gold });
  } catch (err) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) {}
    }
    return res.status(500).json({ error: 'No se pudo reclamar.' });
  } finally {
    if (client) client.release();
  }
});

// ========================================================
// DATOS DEL JUGADOR (logros y progreso del navegador, solo claves permitidas)
// ========================================================
const USER_DATA_KEYS = new Set(['cloneXit.achv95.v1', 'cloneXit.friends.v1', 'cloneXit.skills.v1', 'cloneXit.profileExtra.v1', 'cloneXit.stash.v1']);

app.get('/api/data/:key', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const key = String(req.params.key || '');
  if (!USER_DATA_KEYS.has(key)) return res.status(400).json({ error: 'Clave no permitida.' });
  try {
    const r = await pool.query('SELECT value, updated_at FROM user_data WHERE user_id = $1 AND data_key = $2', [auth.id, key]);
    res.json({ value: r.rows[0] ? r.rows[0].value : null, updatedAt: r.rows[0] ? r.rows[0].updated_at : null });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cargar.' });
  }
});

app.put('/api/data/:key', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const key = String(req.params.key || '');
  if (!USER_DATA_KEYS.has(key)) return res.status(400).json({ error: 'Clave no permitida.' });
  const value = (req.body || {}).value;
  if (value === undefined) return res.status(400).json({ error: 'Falta el valor.' });
  if (JSON.stringify(value).length > 200000) return res.status(413).json({ error: 'Datos demasiado grandes.' });
  try {
    await pool.query(
      `INSERT INTO user_data (user_id, data_key, value, updated_at) VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
       ON CONFLICT (user_id, data_key) DO UPDATE SET value = EXCLUDED.value, updated_at = CURRENT_TIMESTAMP`,
      [auth.id, key, JSON.stringify(value)]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo guardar.' });
  }
});

app.get('/api/health', (req, res) => {
  const ready = dbReady && !!process.env.DATABASE_URL;
  res.status(ready ? 200 : 503).json({
    status: ready ? 'online' : 'degraded',
    database: ready ? 'ready' : 'unavailable',
    reason: ready ? null : (dbInitError || 'db_not_configured'),
    game: 'Dead Horizon Multiplayer Server',
    time: new Date()
  });
});

// ========================================================
// 5. MULTIJUGADOR POR SALAS (WEBSOCKETS)
//    Cada jugador entra a una sala-mundo. Movimiento, disparos y chat
//    solo llegan a los jugadores de esa sala.
// ========================================================
const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });
const clients = new Map();   // ws -> { id, username, room }
const rooms = new Map();     // code -> { code, host, members: Set<ws>, spectators: Set<ws>, watchers: Set<ws>, started, createdAt }
const MAX_SPECTATORS = 10;
const MAX_ROOM = 8;
const RECONNECT_GRACE_MS = 45_000;
const globalHistory = []; // últimos 50 mensajes del chat global

function roomCode() {
  const chars = PLAYER_ID_ALPHABET;
  let c;
  do {
    c = 'CX-' + Array.from(crypto.randomBytes(4), (x) => chars[x % chars.length]).join('');
  } while (rooms.has(c));
  return c;
}

function sendTo(ws, data) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
}

function roomMembers(room, exclude = null) {
  return Array.from(room.members).filter((w) => w !== exclude).map((w) => clients.get(w)).filter(Boolean);
}

function broadcastRoom(room, data, exclude = null) {
  const payload = JSON.stringify(data);
  for (const w of room.members) {
    if (w !== exclude && w.readyState === WebSocket.OPEN) w.send(payload);
  }
}

function broadcastRoomUpdate(room) {
  const members = roomMembers(room);
  const names = members.map((p) => p.username);
  const hostMe = members.find((p) => p.id === room.host && !p.disconnectedAt);
  broadcastRoom(room, {
    type: 'room_update', code: room.code,
    host: hostMe ? hostMe.username : '',
    hostId: hostMe ? hostMe.id : null,
    players: names,
    state: buildRoomSnapshot(room, clients)
  });
}

function leaveRoom(ws) {
  const me = clients.get(ws);
  if (!me || !me.room) return;
  const room = rooms.get(me.room);
  me.room = null;
  if (!room) return;
  room.members.delete(ws);
  room.spectators.delete(ws);
  room.watchers.delete(ws);
  if (room.members.size === 0) {
    for (const w of Array.from(room.spectators)) {
      const c = clients.get(w);
      if (c) c.spectating = null;
      sendTo(w, { type: 'spectate_ended', reason: 'room_closed' });
    }
    room.spectators.clear();
    rooms.delete(room.code);
  } else {
    room.revision = (Number(room.revision) || 0) + 1;
    updateZombieStream(room);
    room.host = electRoomHost(room, clients, room.host);
    broadcastRoom(room, { type: 'player_left', id: me.id });
    sendSpectators(room, { type: 'player_left', id: me.id });
    broadcastRoomUpdate(room);
  }
}

function roomPlayers(room) {
  return roomMembers(room).map((p) => ({
    id: p.id, username: p.username,
    x: Number.isFinite(p.x) ? p.x : 0,
    y: Number.isFinite(p.y) ? p.y : 0,
    z: Number.isFinite(p.z) ? p.z : 16,
    yaw: Number.isFinite(p.yaw) ? p.yaw : 0,
    action: 'idle',
    health: typeof p.health === 'number' ? p.health : 100,
    connected: !p.disconnectedAt
  }));
}

// ---------- modo espectador ----------
// spectators: cuentas que ven la partida desde fuera (no cuentan como jugadores).
// watchers: quienes necesitan ver los infectados del otro jugador (espectadores y jugadores caídos).
function sendSpectators(room, data) {
  if (!room || !room.spectators || room.spectators.size === 0) return;
  const payload = JSON.stringify(data);
  for (const w of room.spectators) if (w.readyState === WebSocket.OPEN) w.send(payload);
}

function updateZombieStream(room) {
  const on = room.watchers.size > 0;
  if (room._stream === on) return;
  room._stream = on;
  broadcastRoom(room, { type: 'spec_stream', on });
}

function stopSpectating(ws, reason = 'stop', notify = true) {
  const me = clients.get(ws);
  if (!me || !me.spectating) return;
  const room = rooms.get(me.spectating);
  me.spectating = null;
  if (room) {
    room.spectators.delete(ws);
    room.watchers.delete(ws);
    updateZombieStream(room);
  }
  if (notify) sendTo(ws, { type: 'spectate_ended', reason });
}

function joinRoom(ws, room) {
  const me = clients.get(ws);
  if (!me || !room || rooms.get(room.code) !== room) return false;
  // Repetir la entrada a la misma sala no debe borrar la sala si el jugador era el último miembro.
  if (me.room === room.code && room.members.has(ws)) {
    const players = roomPlayers(room);
    const hostMe = roomMembers(room).find((p) => p.id === room.host);
    const snapshot = buildRoomSnapshot(room, clients);
    sendTo(ws, { type: 'room_joined', code: room.code, host: hostMe ? hostMe.username : me.username, hostId: room.host, players: players.map((p) => p.username), selfId: me.id, state: snapshot });
    sendTo(ws, { type: 'init', selfId: me.id, players: players.filter((p) => p.id !== me.id), room: snapshot });
    return true;
  }
  leaveRoom(ws);
  // Si la salida anterior cerró esta misma sala, nunca insertar en una referencia huérfana.
  if (rooms.get(room.code) !== room) return false;
  room.members.add(ws);
  me.room = room.code;
  me.roomJoinedAt = Date.now();
  me.disconnectedAt = null;
  if (!Number.isSafeInteger(room.revision)) room.revision = 0;
  room.revision += 1;
  const players = roomPlayers(room);
  const hostMe = roomMembers(room).find((p) => p.id === room.host);
  const snapshot = buildRoomSnapshot(room, clients);
  sendTo(ws, { type: 'room_joined', code: room.code, host: hostMe ? hostMe.username : me.username, hostId: room.host, players: players.map((p) => p.username), selfId: me.id, state: snapshot });
  sendTo(ws, { type: 'init', selfId: me.id, players: players.filter((p) => p.id !== me.id), room: snapshot });
  const joinedPayload = { type: 'player_joined', player: {
    id: me.id, username: me.username,
    x: Number.isFinite(me.x) ? me.x : 0,
    y: Number.isFinite(me.y) ? me.y : 0,
    z: Number.isFinite(me.z) ? me.z : 16,
    yaw: Number.isFinite(me.yaw) ? me.yaw : 0,
    action: 'idle',
    health: Number.isFinite(me.health) ? Math.max(0, Math.min(100, me.health)) : 100,
    seq: Number.isSafeInteger(me.stateSeq) ? me.stateSeq : 0,
    connected: true
  } };
  broadcastRoom(room, joinedPayload, ws);
  sendSpectators(room, joinedPayload);
  if (room.watchers.size > 0) sendTo(ws, { type: 'spec_stream', on: true });
  broadcastRoomUpdate(room);
  return true;
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  const id = 'p_' + crypto.randomBytes(4).toString('hex');
  clients.set(ws, { id, username: 'Superviviente', room: null, friends: new Set(), x: 0, y: 0, z: 16, yaw: 0 });
  sendTo(ws, { type: 'init', selfId: id, players: [] });

  ws.on('message', async (message) => {
    let msg;
    try { msg = JSON.parse(message); } catch (e) { return; }
    const me = clients.get(ws);
    if (!me) return;
    if (!me.joined && msg.type !== 'join' && msg.type !== 'ping') return;

    if (msg.type === 'join') {
      // Una conexión solo puede fijar su identidad una vez.
      if (me.joined) return;
      const suppliedToken = String(msg.token || '').trim();
      if (suppliedToken) {
        try {
          if (!dbReady) throw new Error('Database unavailable');
          const identity = await resolveSocketIdentity(suppliedToken, {
            verify: (token) => jwt.verify(token, JWT_SECRET),
            findUser: async (accountId) => {
              const result = await pool.query(
                'SELECT id, username FROM users WHERE id = $1 LIMIT 1',
                [accountId]
              );
              return result.rows[0] || null;
            }
          });
          if (clients.get(ws) !== me || ws.readyState !== WebSocket.OPEN) return;
          me.accountId = identity.accountId;
          me.username = identity.username;
          me.authenticated = true;
        } catch (e) {
          sendTo(ws, { type: 'auth_error', error: 'Sesión no válida. Vuelve a iniciar sesión.' });
          ws.close(4001, 'Invalid authentication');
          return;
        }
      } else {
        // Los invitados no pueden elegir el nombre de una cuenta existente.
        me.username = 'Invitado_' + me.id.slice(-6);
        me.authenticated = false;
      }
      me.joined = true;
      me.avatar = String(msg.avatar || me.avatar || '').slice(0, 16);
      const resumed = me.authenticated
        ? rebindDisconnectedSession({ socket: ws, client: me, clients, rooms, now: Date.now() })
        : null;
      sendTo(ws, { type: 'global_history', messages: globalHistory });
      if (resumed && resumed.room) {
        const room = resumed.room;
        const snapshot = buildRoomSnapshot(room, clients);
        const players = roomPlayers(room);
        const hostMe = roomMembers(room).find((p) => p.id === room.host && !p.disconnectedAt);
        sendTo(ws, { type: 'room_joined', code: room.code, host: hostMe ? hostMe.username : '', hostId: room.host, players: players.map((p) => p.username), selfId: me.id, resumed: true, state: snapshot });
        sendTo(ws, { type: 'init', selfId: me.id, players: players.filter((p) => p.id !== me.id), room: snapshot });
        broadcastRoom(room, { type: 'player_reconnected', id: me.id, username: me.username, state: snapshot }, ws);
        broadcastRoomUpdate(room);
      }
      return;
    }

    // ---------- chat global ----------
    if (msg.type === 'global_chat') {
      const text = String(msg.text || '').trim().slice(0, 200);
      if (!text) return;
      const entry = { username: me.username, avatar: me.avatar, text, ts: Date.now() };
      globalHistory.push(entry);
      if (globalHistory.length > 50) globalHistory.shift();
      const payload = JSON.stringify({ type: 'global_chat', ...entry });
      for (const w of clients.keys()) {
        if (w.readyState === WebSocket.OPEN) w.send(payload);
      }
      return;
    }

    // ---------- mensajes privados (guardados; notifican si está conectado) ----------
    if (msg.type === 'dm') {
      if (!me.authenticated || !Number.isSafeInteger(Number(me.accountId))) {
        return sendTo(ws, { type: 'dm_error', error: 'Inicia sesión para enviar mensajes privados.' });
      }
      const to = String(msg.to || '').trim().slice(0, 40);
      const text = String(msg.text || '').trim().slice(0, 300);
      if (!to || !text) return;
      let recipient;
      try {
        const lookup = await pool.query(
          'SELECT id, username FROM users WHERE lower(username) = lower($1) LIMIT 2',
          [to]
        );
        if (lookup.rows.length !== 1) {
          return sendTo(ws, { type: 'dm_error', error: lookup.rows.length ? 'El nombre del destinatario no es único.' : 'No existe ese jugador.' });
        }
        recipient = lookup.rows[0];
        if (Number(recipient.id) === Number(me.accountId)) {
          return sendTo(ws, { type: 'dm_error', error: 'No puedes escribirte a ti mismo.' });
        }
        await pool.query(
          'INSERT INTO direct_messages (from_user_id, to_user_id, from_name, to_name, text) VALUES ($1, $2, $3, $4, $5)',
          [me.accountId, recipient.id, me.username, recipient.username, text]
        );
      } catch (err) {
        return sendTo(ws, { type: 'dm_error', error: 'No se pudo guardar el mensaje.' });
      }
      const entry = { type: 'dm', from: me.username, avatar: me.avatar, to: recipient.username, text, ts: Date.now() };
      let delivered = false;
      for (const [w, c] of clients) {
        if (Number(c.accountId) === Number(recipient.id) && c.authenticated && w.readyState === WebSocket.OPEN) {
          w.send(JSON.stringify(entry));
          delivered = true;
        }
      }
      sendTo(ws, { ...entry, delivered });
      return;
    }

    if (msg.type === 'dm_history') {
      const other = String(msg.with || '').trim().slice(0, 40);
      if (!me.authenticated || !other || !process.env.DATABASE_URL) {
        return sendTo(ws, { type: 'dm_history', with: other, messages: [] });
      }
      try {
        const lookup = await pool.query(
          'SELECT id, username FROM users WHERE lower(username) = lower($1) LIMIT 2',
          [other]
        );
        if (lookup.rows.length !== 1) {
          return sendTo(ws, { type: 'dm_error', error: 'No se encontró una cuenta única para esa conversación.' });
        }
        const otherId = Number(lookup.rows[0].id);
        const r = await pool.query(
          `SELECT from_name, to_name, text, created_at FROM direct_messages
           WHERE (from_user_id = $1 AND to_user_id = $2)
              OR (from_user_id = $2 AND to_user_id = $1)
           ORDER BY created_at DESC LIMIT 50`,
          [me.accountId, otherId]
        );
        sendTo(ws, { type: 'dm_history', with: other, messages: r.rows.reverse().map((x) => ({
          from: x.from_name, to: x.to_name, text: x.text, ts: new Date(x.created_at).getTime()
        })) });
      } catch (err) {
        sendTo(ws, { type: 'dm_error', error: 'No se pudo cargar la conversación.' });
      }
      return;
    }

    if (msg.type === 'room_list') {
      const list = Array.from(rooms.values())
        .filter((r) => r.members.size > 0)
        .map((r) => ({ code: r.code, count: r.members.size, names: roomMembers(r).map((p) => p.username).slice(0, 8) }));
      sendTo(ws, { type: 'room_list', rooms: list });
      return;
    }

    if (msg.type === 'room_create') {
      const room = { code: roomCode(), host: me.id, members: new Set(), spectators: new Set(), watchers: new Set(), started: false, revision: 1, zombies: [], zombieSeq: 0, zombieUpdatedAt: 0, createdAt: Date.now() };
      rooms.set(room.code, room);
      joinRoom(ws, room);
      return;
    }

    if (msg.type === 'room_join') {
      const code = String(msg.code || '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) return sendTo(ws, { type: 'room_error', error: 'Esa sala no existe o ya se cerró.' });
      const admission = checkRoomAdmission(
        Array.from(room.members, (memberWs) => [memberWs, clients.get(memberWs)]),
        { socket: ws, accountId: me.accountId, authenticated: me.authenticated },
        MAX_ROOM
      );
      if (admission.reason === 'duplicate_account') {
        return sendTo(ws, { type: 'room_error', error: 'Esta cuenta ya tiene una sesión dentro de esa sala.' });
      }
      if (admission.reason === 'full') return sendTo(ws, { type: 'room_error', error: 'La sala está llena.' });
      if (!joinRoom(ws, room)) return sendTo(ws, { type: 'room_error', error: 'La sala cambió mientras intentabas entrar. Actualiza la lista.' });
      return;
    }

    if (msg.type === 'room_leave') {
      leaveRoom(ws);
      sendTo(ws, { type: 'room_left' });
      return;
    }

    // ---------- ver la partida de un amigo en vivo ----------
    // Lista de amigos del jugador (solo nombres): sirve para decidir quién puede verle la partida
    if (msg.type === 'set_friends') {
      const names = Array.isArray(msg.names) ? msg.names : [];
      me.friends = new Set(names.slice(0, 300).map((n) => String(n || '').trim().toLowerCase()).filter(Boolean));
      return;
    }

    if (msg.type === 'spectate_friend') {
      const wanted = String(msg.target || '').trim().toLowerCase();
      if (!wanted) return;
      if (!me.authenticated || !Number.isSafeInteger(Number(me.accountId))) {
        return sendTo(ws, { type: 'spectate_error', error: 'Inicia sesión para usar el modo espectador.' });
      }
      if (wanted === me.username.toLowerCase()) return sendTo(ws, { type: 'spectate_error', error: 'No puedes verte a ti mismo.' });
      const matches = [];
      for (const [w, c] of clients) {
        if (w !== ws && c.username.toLowerCase() === wanted && c.room && c.authenticated) matches.push([w, c]);
      }
      if (matches.length !== 1) {
        return sendTo(ws, { type: 'spectate_error', error: matches.length ? 'Hay varias cuentas con ese nombre; no se puede identificar al jugador.' : 'Ese jugador no está en una partida ahora.' });
      }
      const [targetWs, target] = matches[0];
      const troom = rooms.get(target.room);
      if (!troom) return sendTo(ws, { type: 'spectate_error', error: 'Ese jugador no está en una partida ahora.' });
      // La autorización se consulta en la base de datos; no se confía en la lista enviada por el navegador.
      try {
        const friendship = await pool.query(
          `SELECT 1 FROM friend_requests
           WHERE status = 'aceptada'
             AND ((from_user_id = $1 AND to_user_id = $2)
               OR (from_user_id = $2 AND to_user_id = $1))
           LIMIT 1`,
          [target.accountId, me.accountId]
        );
        if (!friendship.rows.length) {
          return sendTo(ws, { type: 'spectate_error', error: 'Solo puedes ver partidas de jugadores que sean tus amigos.' });
        }
        // Revalidar ambos sockets después del await para no adjuntar conexiones cerradas o movidas.
        if (clients.get(ws) !== me || ws.readyState !== WebSocket.OPEN ||
            clients.get(targetWs) !== target || target.room !== troom.code ||
            rooms.get(troom.code) !== troom) return;
      } catch (err) {
        return sendTo(ws, { type: 'spectate_error', error: 'No se pudo verificar la amistad.' });
      }
      if (!troom.started) return sendTo(ws, { type: 'spectate_error', error: 'Su partida todavía no empezó.' });
      if (troom.spectators.size >= MAX_SPECTATORS) return sendTo(ws, { type: 'spectate_error', error: 'Ya hay demasiados espectadores en esa partida.' });
      stopSpectating(ws, 'switch', false);
      leaveRoom(ws);
      troom.spectators.add(ws);
      troom.watchers.add(ws);
      me.spectating = troom.code;
      sendTo(ws, { type: 'spectate_started', code: troom.code, target: target.username, targetId: target.id, players: roomPlayers(troom) });
      sendTo(targetWs, { type: 'spectated_by', username: me.username });
      updateZombieStream(troom);
      return;
    }

    if (msg.type === 'spectate_stop') {
      stopSpectating(ws, 'stop');
      return;
    }

    const room = me.room ? rooms.get(me.room) : null;
    if (!room) return; // sin sala no hay sincronización

    // Solo el anfitrión puede publicar el estado autoritativo de infectados.
    // El servidor valida y conserva la última instantánea para entradas y reconexiones.
    if (msg.type === 'zombie_state') {
      const accepted = acceptHostZombieSnapshot(room, me.id, msg.z, Date.now());
      if (!accepted) return;
      broadcastRoom(room, {
        type: 'zombie_state', hostId: me.id, seq: accepted.seq, z: accepted.zombies
      }, ws);
      return;
    }

    // Un jugador caído pide ver los infectados del compañero al que observa
    if (msg.type === 'spec_watch') {
      if (msg.on) room.watchers.add(ws); else room.watchers.delete(ws);
      updateZombieStream(room);
      return;
    }

    // Instantánea de infectados cercanos (solo se reenvía a quien la pidió)
    if (msg.type === 'spec_zombies') {
      if (!room.watchers.size || !Array.isArray(msg.z)) return;
      const payload = JSON.stringify({ type: 'spec_zombies', id: me.id, z: msg.z.slice(0, 40) });
      for (const w of room.watchers) if (w !== ws && w.readyState === WebSocket.OPEN) w.send(payload);
      return;
    }

    // Iniciar partida: avisa a todos los de la sala (aunque sea un solo jugador)
    if (msg.type === 'room_start') {
      if (room.host !== me.id || me.disconnectedAt) {
        return sendTo(ws, { type: 'room_error', error: 'Solo el anfitrión actual puede iniciar la partida.' });
      }
      room.started = true;
      room.revision = (Number(room.revision) || 0) + 1;
      const state = buildRoomSnapshot(room, clients);
      broadcastRoom(room, { type: 'room_started', code: room.code, by: me.username, members: roomMembers(room).map((p) => p.username), state });
      return;
    }

    if (msg.type === 'move') {
      const coords = [msg.x, msg.y, msg.z, msg.yaw];
      if (!coords.every((v) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 100000)) return;
      me.x = msg.x; me.y = msg.y; me.z = msg.z; me.yaw = msg.yaw;
      me.stateSeq = Number.isSafeInteger(me.stateSeq) ? me.stateSeq + 1 : 1;
      if (typeof msg.health === 'number' && Number.isFinite(msg.health)) me.health = Math.max(0, Math.min(100, msg.health));
      const action = typeof msg.action === 'string' ? msg.action.slice(0, 24) : 'idle';
      const movedPayload = { type: 'player_moved', id: me.id, seq: me.stateSeq, x: me.x, y: me.y, z: me.z, yaw: me.yaw, action, health: me.health };
      broadcastRoom(room, movedPayload, ws);
      sendSpectators(room, movedPayload);
      return;
    }

    if (msg.type === 'shoot') {
      const validVector = (v) => v && typeof v === 'object' &&
        ['x', 'y', 'z'].every((k) => typeof v[k] === 'number' && Number.isFinite(v[k]) && Math.abs(v[k]) <= 100000);
      if (!validVector(msg.origin) || !validVector(msg.direction)) return;
      broadcastRoom(room, {
        type: 'player_shoot', id: me.id, origin: msg.origin,
        direction: msg.direction, weapon: String(msg.weapon || '').slice(0, 40)
      }, ws);
      return;
    }

    // Clanes: chat y aviso de guerra llegan a todos los jugadores conectados
    if (msg.type === 'clan_chat') {
      // solo llega a los miembros del mismo clan (según la base de datos)
      let allowed = new Set();
      try {
        if (process.env.DATABASE_URL && me.accountId) {
          const r = await pool.query(
            `SELECT u.username FROM clan_members m
             JOIN clan_members m2 ON m2.clan_id = m.clan_id
             JOIN users u ON u.id = m2.user_id
             WHERE m.user_id = $1`, [me.accountId]);
          allowed = new Set(r.rows.map((x) => String(x.username).toLowerCase()));
        }
      } catch (e) { /* sin clan */ }
      if (!allowed.size) return;
      const out = JSON.stringify({ ...msg, from: me.username, user: me.username });
      for (const [w, c] of clients) {
        if (w !== ws && w.readyState === WebSocket.OPEN && allowed.has(String(c.username).toLowerCase())) w.send(out);
      }
      return;
    }
    if (msg.type === 'clan_war_start') {
      const out = JSON.stringify({ ...msg, user: me.username });
      for (const w of clients.keys()) if (w !== ws && w.readyState === WebSocket.OPEN) w.send(out);
      return;
    }
    // Logros públicos: se reenvían a la sala
    if (msg.type === 'achievements') {
      const vr = me.room ? rooms.get(me.room) : null;
      if (vr) broadcastRoom(vr, { type: 'achievements', from: me.username, payload: msg.payload }, ws);
      return;
    }

    // Invitaciones de dúo: el servidor valida amistad y presencia en la misma sala.
    if (msg.type === 'duo_invite') {
      const room = me.room ? rooms.get(me.room) : null;
      if (!me.authenticated || !room || !dbReady) {
        sendTo(ws, { type: 'duo_invite_error', error: 'Debes estar conectado a una sala con tu cuenta para invitar.' });
        return;
      }
      const recipient = findUniqueSocketRecipient(
        Array.from(room.members, (memberWs) => [memberWs, clients.get(memberWs)]),
        { sender: ws, targetUsername: String(msg.to || ''), openState: WebSocket.OPEN }
      );
      if (!recipient) {
        sendTo(ws, { type: 'duo_invite_error', error: 'Ese amigo no está conectado en esta sala.' });
        return;
      }
      const [targetWs, target] = recipient;
      if (!target.authenticated || !Number.isSafeInteger(Number(target.accountId))) {
        sendTo(ws, { type: 'duo_invite_error', error: 'El amigo debe entrar con su cuenta.' });
        return;
      }
      try {
        const friendship = await pool.query(
          `SELECT id FROM friend_requests
           WHERE status = 'aceptada'
             AND ((from_user_id = $1 AND to_user_id = $2)
               OR (from_user_id = $2 AND to_user_id = $1))
           LIMIT 1`,
          [me.accountId, target.accountId]
        );
        if (!friendship.rows.length) {
          sendTo(ws, { type: 'duo_invite_error', error: 'Solo puedes invitar a amigos que hayan aceptado tu solicitud.' });
          return;
        }
        if (clients.get(ws) !== me || clients.get(targetWs) !== target ||
            ws.readyState !== WebSocket.OPEN || targetWs.readyState !== WebSocket.OPEN ||
            me.room !== target.room) return;
        sendTo(targetWs, {
          type: 'duo_invite',
          from: me.username,
          to: target.username,
          accepted: !!msg.accepted
        });
      } catch (_) {
        sendTo(ws, { type: 'duo_invite_error', error: 'No se pudo validar la amistad. Inténtalo de nuevo.' });
      }
      return;
    }

    // Chat de voz (WebRTC): solo se reenvía la señalización entre jugadores de la MISMA sala
    if (msg.type === 'rtc_signal') {
      const vroom = me.room ? rooms.get(me.room) : null;
      if (!vroom) return;
      if (JSON.stringify(msg.data || {}).length > 8000) return;
      const recipient = findUniqueSocketRecipient(
        Array.from(vroom.members, (w) => [w, clients.get(w)]),
        {
          sender: ws,
          targetId: String(msg.toId || ''),
          targetUsername: String(msg.to || ''),
          openState: WebSocket.OPEN
        }
      );
      if (!recipient) return;
      const [targetWs] = recipient;
      sendTo(targetWs, { type: 'rtc_signal', from: me.username, fromId: me.id, data: msg.data });
      return;
    }

    // Regalos de inventario: solo el destinatario de esta misma sala los recibe.
    if (msg.type === 'ammo_gift' || msg.type === 'heal_gift') {
      const targetId = typeof msg.targetId === 'string' ? msg.targetId.slice(0, 80) : '';
      const targetWs = Array.from(room.members).find((memberWs) => {
        const member = clients.get(memberWs);
        return member && member.id === targetId && !member.disconnectedAt;
      });
      if (!targetWs || targetWs === ws) return;
      if (msg.type === 'ammo_gift') {
        const ammoType = ['ammo_pistol', 'ammo_rifle'].includes(msg.ammoType) ? msg.ammoType : null;
        const qty = Number(msg.qty);
        const allowedQty = ammoType === 'ammo_pistol' ? 8 : ammoType === 'ammo_rifle' ? 15 : 0;
        if (!ammoType || qty !== allowedQty) return;
        sendTo(targetWs, { type: 'ammo_gift', id: me.id, from: me.username, ammoType, qty });
      } else {
        const hp = Number(msg.hp);
        if (hp !== 30 && hp !== 65) return;
        sendTo(targetWs, { type: 'heal_gift', id: me.id, from: me.username, hp });
      }
      return;
    }

    // Avisos visuales y tácticos: se reenvían al resto de la sala.
    if (['beacon_flare','radar_ping','tactical_ping','team_emote','vehicle_horn','zombie_eliminated'].includes(msg.type)) {
      broadcastRoom(room, { ...msg, id: me.id, username: me.username }, ws);
      return;
    }

    // Revivir compañeros caídos
    if (msg.type === 'set_profile') {
      me.avatar = String(msg.avatar || '').slice(0, 16);
      return;
    }
    if (msg.type === 'revive_downed' || msg.type === 'revive_up') {
      broadcastRoom(room, { type: msg.type, id: me.id, username: me.username, x: Number(msg.x) || 0, z: Number(msg.z) || 0 }, ws);
      return;
    }
    if (msg.type === 'revive_do') {
      const target = roomMembers(room).find((p) => p.username === String(msg.target || ''));
      if (!target) return;
      for (const w of room.members) {
        if (clients.get(w) === target) sendTo(w, { type: 'revive_do', by: me.username });
      }
      broadcastRoom(room, { type: 'revive_up', id: target.id, username: target.username }, ws);
      return;
    }

    if (msg.type === 'chat') {
      const text = String(msg.text || '').trim().slice(0, 120);
      if (!text) return;
      broadcastRoom(room, { type: 'chat_msg', id: me.id, username: me.username, avatar: me.avatar, text });
      return;
    }
  });

  ws.on('close', () => {
    const disconnected = clients.get(ws);
    stopSpectating(ws, 'close', false);
    if (disconnected && disconnected.authenticated && disconnected.room) {
      const room = rooms.get(disconnected.room);
      if (room && room.members.has(ws)) {
        disconnected.disconnectedAt = Date.now();
        room.watchers.delete(ws);
        disconnected.reconnectTimer = setTimeout(() => {
          if (clients.get(ws) !== disconnected || !disconnected.disconnectedAt) return;
          leaveRoom(ws);
          clients.delete(ws);
        }, RECONNECT_GRACE_MS);
        disconnected.reconnectTimer.unref?.();
        room.host = electRoomHost(room, clients, room.host);
        room.revision = (Number(room.revision) || 0) + 1;
        broadcastRoom(room, { type: 'player_disconnected', id: disconnected.id, username: disconnected.username, reconnectWindowMs: RECONNECT_GRACE_MS });
        broadcastRoomUpdate(room);
        return;
      }
    }
    leaveRoom(ws);
    clients.delete(ws);
  });
});

server.listen(port, () => {
  console.log(`Servidor Multijugador y API Dead Horizon activo en puerto ${port}`);
});

          THEN (cloud_saves.save_data #>> '{stats,distance}')::numeric ELSE 0 END,
        COALESCE(NULLIF(cloud_saves.save_data->>'updatedAt', '')::timestamptz, cloud_saves.updated_at)
      )
      RETURNING user_id
    `, [auth.id, slot, serialized, incomingUpdatedAt]);
    if (r.rowCount === 0) {
      const exists = await pool.query('SELECT 1 FROM users WHERE id = $1', [auth.id]);
      if (!exists.rows.length) return res.status(404).json({ error: 'La cuenta ya no existe.' });
      return res.status(409).json({ error: 'Existe una partida más reciente en la nube. Se conservaron esos datos.' });
    }
    res.json({ success: true, message: 'Partida sincronizada en Neon Cloud.' });
  } catch (err) {
    console.error('Error en /api/saves/cloud-save:', err.message);
    res.status(500).json({ error: 'No se pudo guardar en la nube. Intenta de nuevo.' });
  }
});

// Caché en memoria para búsquedas instantáneas (TTL: 45 segundos)
const userSearchCache = new Map();

// Buscar si una cuenta existe por nombre o ID antes de agregarla (optimizado e indexado)
app.get('/api/users/search', async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.json({ found: false });
  const key = q.toLowerCase();
  const cached = userSearchCache.get(key);
  if (cached && Date.now() < cached.exp) {
    res.setHeader('X-Cache', 'HIT');
    return res.json(cached.data);
  }
  if (!process.env.DATABASE_URL) return res.json({ found: true, user: { nick: q, id: null } });
  try {
    const r = await pool.query(
      'SELECT id, username, player_id, created_at FROM users WHERE lower(username) = $1 OR lower(player_id) = $1 LIMIT 1',
      [key]
    );
    let data;
    if (!r.rows.length) {
      data = { found: false };
    } else {
      const u = r.rows[0];
      data = { found: true, user: { nick: u.username, id: u.player_id || ('CX-' + u.id), createdAt: u.created_at } };
    }
    userSearchCache.set(key, { data, exp: Date.now() + 45000 });
    if (userSearchCache.size > 200) {
      const oldest = userSearchCache.keys().next().value;
      userSearchCache.delete(oldest);
    }
    res.setHeader('X-Cache', 'MISS');
    return res.json(data);
  } catch (err) {
    return res.status(500).json({ error: 'Error al buscar usuario.' });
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
// Sincronización acumulativa de estadísticas por partida.
// El bloqueo de fila hace que dos dispositivos puedan fusionar en paralelo sin pisarse.
app.post('/api/saves/match-ledger', saveRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const userId = Number(auth.id);
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    return res.status(401).json({ error: 'La sesión no identifica una cuenta válida.' });
  }

  let incoming;
  try {
    incoming = normalizeMatchLedger(req.body?.ledger);
  } catch (err) {
    return res.status(400).json({ error: err.message || 'El registro de partidas no es válido.' });
  }

  let client;
  let transactionStarted = false;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    transactionStarted = true;
    const emptyLedger = JSON.stringify({ version: 1, legacy: {}, runs: {} });
    const inserted = await client.query(
      "INSERT INTO cloud_saves (user_id, save_slot, save_data) VALUES ($1, 'stats-ledger', $2::jsonb) ON CONFLICT (user_id, save_slot) DO NOTHING RETURNING user_id",
      [userId, emptyLedger]
    );
    const current = await client.query(
      "SELECT save_data FROM cloud_saves WHERE user_id = $1 AND save_slot = 'stats-ledger' FOR UPDATE",
      [userId]
    );
    if (!current.rows.length) throw new Error('No se pudo bloquear el registro de estadísticas.');
    let currentLedger;
    if (inserted.rowCount === 1) {
      // Migración de lectura única: el agregado anterior se conserva como base,
      // y a partir de aquí solo se suman registros de partidas identificadas.
      const legacy = await client.query(
        "SELECT save_data FROM cloud_saves WHERE user_id = $1 AND save_slot = 'stats' LIMIT 1",
        [userId]
      );
      currentLedger = normalizeMatchLedger({
        version: 1,
        legacy: legacy.rows[0]?.save_data?.stats || {},
        runs: {}
      });
    } else {
      currentLedger = normalizeMatchLedger(current.rows[0].save_data);
    }
    const merged = mergeMatchLedgers(currentLedger, incoming);
    await client.query(
      "UPDATE cloud_saves SET save_data = $2::jsonb, updated_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND save_slot = 'stats-ledger'",
      [userId, JSON.stringify(merged)]
    );
    await client.query('COMMIT');
    transactionStarted = false;
    return res.json({ success: true, ledger: merged });
  } catch (err) {
    if (client && transactionStarted) {
      try { await client.query('ROLLBACK'); } catch (_) { /* conservar el error original */ }
    }
    console.error('Error en /api/saves/match-ledger:', err.message);
    if (err instanceof RangeError) {
      return res.status(413).json({ error: err.message || 'El registro combinado supera el tamaño permitido.' });
    }
    return res.status(500).json({ error: 'No se pudieron fusionar las estadísticas.' });
  } finally {
    client?.release();
  }
});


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

app.get('/api/verified', (req, res) => {
  const nicks = String(process.env.VERIFIED_NICKS || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  res.json({ ids: [], nicks });
});

// Disponibilidad de un nombre ("name") o apodo ("nick") para un jugador
app.get('/api/identity/check', async (req, res) => {
  const field = String(req.query.field || '');
  const value = String(req.query.value || '').trim();
  const id = String(req.query.id || '');
  if (!['name', 'nick'].includes(field) || !value) return res.json({ available: false });
  if (!process.env.DATABASE_URL) return res.json({ available: true });
  try {
    const claim = await pool.query(
      'SELECT player_id FROM identity_claims WHERE field = $1 AND lower(value) = lower($2) LIMIT 1',
      [field, value]
    );
    if (claim.rows.length && claim.rows[0].player_id !== id) return res.json({ available: false });
    if (field === 'nick') {
      const acc = await pool.query('SELECT 1 FROM users WHERE lower(username) = lower($1) LIMIT 1', [value]);
      if (acc.rows.length) return res.json({ available: false });
    }
    res.json({ available: true });
  } catch (err) {
    res.status(500).json({ available: false });
  }
});

// Reclama nombre y apodo usando exclusivamente la identidad vinculada a la sesión.
app.post('/api/identity/claim', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;

  const fields = {};
  for (const field of ['name', 'nick']) {
    const value = String((req.body || {})[field] || '').trim();
    if (value.length > 40) return res.status(400).json({ success: false, error: 'Nombre demasiado largo.' });
    if (value) fields[field] = value;
  }
  if (!Object.keys(fields).length) {
    return res.status(400).json({ success: false, error: 'Falta el nombre o apodo.' });
  }

  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const account = await client.query(
      'SELECT player_id FROM users WHERE id = $1 FOR UPDATE',
      [auth.id]
    );
    const playerId = String(account.rows[0]?.player_id || '').trim();
    if (!playerId || !PLAYER_ID_RE.test(playerId)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, error: 'La cuenta no tiene un ID de jugador vinculado.' });
    }

    for (const [field, value] of Object.entries(fields)) {
      const taken = await client.query(
        'SELECT 1 FROM identity_claims WHERE field = $1 AND lower(value) = lower($2) AND player_id <> $3 LIMIT 1',
        [field, value, playerId]
      );
      if (taken.rows.length) {
        await client.query('ROLLBACK');
        return res.status(409).json({ success: false, error: 'Ese nombre o apodo ya está en uso.' });
      }
    }

    await client.query('DELETE FROM identity_claims WHERE player_id = $1', [playerId]);
    for (const [field, value] of Object.entries(fields)) {
      await client.query(
        'INSERT INTO identity_claims (player_id, field, value) VALUES ($1, $2, $3)',
        [playerId, field, value]
      );
    }
    await client.query('COMMIT');
    return res.json({ success: true });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error('Error en /api/identity/claim:', err.message);
    return res.status(500).json({ success: false });
  } finally {
    if (client) client.release();
  }
});

// ========================================================
// TIENDA (monedas y artículos). Los precios viven SOLO en el servidor.
// ========================================================
const SHOP_PRICES = {
  neon: 200, gold: 350, crimson: 250, toxic: 180, void: 400, ice: 180,
  nv_scope: 350
};
const SHOP_BANNERS = new Set(['default', 'neon', 'gold', 'crimson', 'toxic', 'void', 'ice']);
const DAILY_COINS = 100;

async function shopState(userId) {
  const u = await pool.query('SELECT coins, banner_id, daily_claim FROM users WHERE id = $1', [userId]);
  if (!u.rows.length) return null;
  const owned = await pool.query('SELECT item_id FROM shop_owned WHERE user_id = $1', [userId]);
  const today = new Date().toISOString().slice(0, 10);
  const claimed = u.rows[0].daily_claim ? new Date(u.rows[0].daily_claim).toISOString().slice(0, 10) === today : false;
  return {
    coins: u.rows[0].coins ?? 350,
    banner: u.rows[0].banner_id || 'default',
    owned: owned.rows.map((r) => r.item_id),
    dailyClaimedToday: claimed
  };
}

// Estado de la tienda del jugador (monedas, artículos, banner)
app.get('/api/shop/state', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const st = await shopState(auth.id);
    if (!st) return res.status(404).json({ error: 'Cuenta no encontrada.' });
    res.json(st);
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cargar la tienda.' });
  }
});

// Compra un artículo: el precio lo decide el servidor, no el navegador
app.post('/api/shop/buy', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const itemId = String((req.body || {}).itemId || '');
  const price = SHOP_PRICES[itemId];
  if (price === undefined) return res.status(400).json({ error: 'Ese artículo no está en la tienda.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    // Serializa compras de la misma cuenta para impedir doble cobro por solicitudes simultáneas.
    const account = await client.query('SELECT coins FROM users WHERE id = $1 FOR UPDATE', [auth.id]);
    if (!account.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Cuenta no encontrada.' });
    }
    const owned = await client.query('SELECT 1 FROM shop_owned WHERE user_id = $1 AND item_id = $2', [auth.id, itemId]);
    if (owned.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ya tienes este artículo.' });
    }
    if (Number(account.rows[0].coins) < price) {
      await client.query('ROLLBACK');
      return res.status(402).json({ error: 'No tienes suficientes monedas.' });
    }
    const debit = await client.query(
      'UPDATE users SET coins = coins - $2 WHERE id = $1 RETURNING coins',
      [auth.id, price]
    );
    await client.query('INSERT INTO shop_owned (user_id, item_id) VALUES ($1, $2)', [auth.id, itemId]);
    await client.query('COMMIT');
    return res.json({ success: true, coins: debit.rows[0].coins, itemId });
  } catch (err) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) {}
    }
    return res.status(500).json({ error: 'No se pudo completar la compra.' });
  } finally {
    if (client) client.release();
  }
});

// Equipa un banner que ya es tuyo
app.post('/api/shop/equip', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const bannerId = String((req.body || {}).bannerId || 'default');
  if (!SHOP_BANNERS.has(bannerId)) return res.status(400).json({ error: 'Banner no válido.' });
  try {
    if (bannerId !== 'default') {
      const owned = await pool.query('SELECT 1 FROM shop_owned WHERE user_id = $1 AND item_id = $2', [auth.id, bannerId]);
      if (!owned.rows.length) return res.status(403).json({ error: 'No tienes ese banner.' });
    }
    await pool.query('UPDATE users SET banner_id = $2 WHERE id = $1', [auth.id, bannerId]);
    res.json({ success: true, banner: bannerId });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo equipar el banner.' });
  }
});

// Monedas diarias: una vez por día (fecha del servidor)
app.post('/api/shop/daily-claim', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const r = await pool.query(
      `UPDATE users SET coins = coins + $2, daily_claim = CURRENT_DATE
       WHERE id = $1 AND (daily_claim IS NULL OR daily_claim < CURRENT_DATE)
       RETURNING coins`,
      [auth.id, DAILY_COINS]
    );
    if (!r.rows.length) return res.status(409).json({ error: 'Ya reclamaste las monedas de hoy.' });
    res.json({ success: true, coins: r.rows[0].coins, added: DAILY_COINS });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo reclamar.' });
  }
});

// Solicitud de amistad (el usuario que envía se toma de la sesión; el destinatario es un apodo)
app.post('/api/friends/request', friendRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const to = String((req.body || {}).to || '').trim();
  if (!to) return res.status(400).json({ error: 'Falta el destinatario.' });
  if (to.length > 40) return res.status(400).json({ error: 'Destinatario no válido.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const sender = await client.query('SELECT username FROM users WHERE id = $1 LIMIT 1', [auth.id]);
    if (!sender.rows.length) {
      await client.query('ROLLBACK');
      return res.status(401).json({ error: 'La cuenta ya no está disponible.' });
    }
    const requesterName = String(sender.rows[0].username || '').trim();
    if (!requesterName) {
      await client.query('ROLLBACK');
      return res.status(401).json({ error: 'La cuenta no tiene un nombre válido.' });
    }
    const recipient = await client.query(
      'SELECT id, username FROM users WHERE lower(username) = lower($1) ORDER BY id LIMIT 2',
      [to]
    );
    if (!recipient.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'No existe ese jugador.' });
    }
    if (recipient.rows.length !== 1) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ese apodo no identifica una cuenta única.' });
    }
    const target = recipient.rows[0];
    if (Number(target.id) === Number(auth.id)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'No puedes agregarte a ti mismo.' });
    }
    // Serializa solicitudes entre el mismo par de cuentas para evitar duplicados simultáneos.
    const firstId = Math.min(Number(auth.id), Number(target.id));
    const secondId = Math.max(Number(auth.id), Number(target.id));
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [firstId, secondId]);
    const existing = await client.query(
      `SELECT status, from_name, to_name FROM friend_requests
       WHERE (from_user_id = $1 AND to_user_id = $2)
          OR (from_user_id = $2 AND to_user_id = $1)
       ORDER BY created_at DESC LIMIT 1`,
      [auth.id, target.id]
    );
    if (existing.rows.length) {
      const row = existing.rows[0];
      if (row.status === 'aceptada') {
        await client.query('COMMIT');
        return res.json({ success: true, status: 'aceptada' });
      }
      if (row.status === 'enviada') {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: row.from_name.toLowerCase() === String(requesterName).toLowerCase()
          ? 'Ya enviaste una solicitud a ese jugador.'
          : 'Ese jugador ya te envió una solicitud.' });
      }
    }
    await client.query(
      'INSERT INTO friend_requests (from_user_id, to_user_id, from_name, to_name, status) VALUES ($1, $2, $3, $4, \'enviada\')',
      [auth.id, target.id, requesterName, target.username]
    );
    await client.query('COMMIT');
    return res.json({ success: true, status: 'enviada' });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    return res.status(500).json({ error: 'No se pudo enviar la solicitud.' });
  } finally {
    if (client) client.release();
  }
});

// ========================================================
// CLANES (tabla real). Un jugador solo puede estar en un clan.
// ========================================================
const CLAN_KEYS_OK = /^[A-Za-z0-9_ -]{3,40}$/;
const CLAN_TAG_OK = /^[A-Za-z0-9]{2,6}$/;

app.get('/api/clans', async (req, res) => {
  if (!requireDB(res)) return;
  try {
    const r = await pool.query(`
      SELECT c.id, c.name, c.tag, c.level, c.max_members AS max, c.buff, c.description AS desc,
             (SELECT COUNT(*) FROM clan_members m WHERE m.clan_id = c.id)::int AS count,
             COALESCE((SELECT array_agg(u.username ORDER BY u.username) FROM clan_members m JOIN users u ON u.id = m.user_id WHERE m.clan_id = c.id), '{}') AS members
      FROM clans c ORDER BY c.created_at`);
    res.json({ clans: r.rows });
  } catch (err) {
    res.status(500).json({ error: 'No se pudieron cargar los clanes.' });
  }
});

app.post('/api/clans', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const b = req.body || {};
  const name = String(b.name || '').trim();
  const tag = String(b.tag || '').trim().toUpperCase();
  const desc = String(b.desc || '').trim().slice(0, 160);
  if (!CLAN_KEYS_OK.test(name)) return res.status(400).json({ error: 'El nombre del clan debe tener de 3 a 40 caracteres.' });
  if (!CLAN_TAG_OK.test(tag)) return res.status(400).json({ error: 'La etiqueta debe tener de 2 a 6 letras o números.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const inClan = await client.query('SELECT 1 FROM clan_members WHERE user_id = $1', [auth.id]);
    if (inClan.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ya perteneces a un clan. Sal de él primero.' });
    }
    const c = await client.query(
      'INSERT INTO clans (name, tag, leader_id, description) VALUES ($1, $2, $3, $4) RETURNING id',
      [name, tag, auth.id, desc]
    );
    await client.query('INSERT INTO clan_members (user_id, clan_id) VALUES ($1, $2)', [auth.id, c.rows[0].id]);
    await client.query('COMMIT');
    return res.status(201).json({ success: true, id: c.rows[0].id });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    return res.status(err.code === '23505' ? 409 : 500).json({ error: err.code === '23505' ? 'Ese nombre, etiqueta o membresía ya existe.' : 'No se pudo crear el clan.' });
  } finally {
    if (client) client.release();
  }
});

app.post('/api/clans/join', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const clanId = Number((req.body || {}).clanId);
  if (!Number.isSafeInteger(clanId) || clanId <= 0) return res.status(400).json({ error: 'Clan no válido.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    // Bloquear la fila del clan serializa las entradas y evita superar max_members.
    const clan = await client.query('SELECT id, max_members FROM clans WHERE id = $1 FOR UPDATE', [clanId]);
    if (!clan.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'El clan no existe.' });
    }
    const inClan = await client.query('SELECT 1 FROM clan_members WHERE user_id = $1', [auth.id]);
    if (inClan.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ya perteneces a un clan.' });
    }
    const count = await client.query('SELECT COUNT(*)::int AS total FROM clan_members WHERE clan_id = $1', [clanId]);
    if (count.rows[0].total >= clan.rows[0].max_members) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'El clan está lleno.' });
    }
    await client.query('INSERT INTO clan_members (user_id, clan_id) VALUES ($1, $2)', [auth.id, clanId]);
    await client.query('COMMIT');
    return res.json({ success: true, clanId });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    return res.status(err.code === '23505' ? 409 : 500).json({ error: err.code === '23505' ? 'Ya perteneces a un clan.' : 'No se pudo unir al clan.' });
  } finally {
    if (client) client.release();
  }
});

app.post('/api/clans/leave', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const r = await client.query('DELETE FROM clan_members WHERE user_id = $1 RETURNING clan_id', [auth.id]);
    if (!r.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'No perteneces a ningún clan.' });
    }
    // La limpieza ocurre dentro de la misma transacción que la salida.
    await client.query(
      'DELETE FROM clans c WHERE c.id = $1 AND NOT EXISTS (SELECT 1 FROM clan_members m WHERE m.clan_id = c.id)',
      [r.rows[0].clan_id]
    );
    await client.query('COMMIT');
    return res.json({ success: true });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    return res.status(500).json({ error: 'No se pudo salir del clan.' });
  } finally {
    if (client) client.release();
  }
});

app.get('/api/clans/mine', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const r = await pool.query('SELECT c.id, c.name, c.tag, c.level, c.buff, c.description AS desc FROM clan_members m JOIN clans c ON c.id = m.clan_id WHERE m.user_id = $1', [auth.id]);
    res.json({ clan: r.rows[0] || null });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cargar tu clan.' });
  }
});

// ========================================================
// AMIGOS: listar y responder solicitudes
// ========================================================
app.get('/api/friends', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const r = await pool.query(
      `SELECT COALESCE(sender.username, fr.from_name) AS from_name,
              COALESCE(recipient.username, fr.to_name) AS to_name,
              COALESCE(sender.player_id, '') AS from_id,
              COALESCE(recipient.player_id, '') AS to_id,
              fr.status
       FROM friend_requests fr
       LEFT JOIN users sender ON sender.id = fr.from_user_id
       LEFT JOIN users recipient ON recipient.id = fr.to_user_id
       WHERE fr.from_user_id = $1 OR fr.to_user_id = $1
       ORDER BY fr.created_at DESC LIMIT 200`, [auth.id]);
    res.json({ friends: r.rows });
  } catch (err) {
    res.status(500).json({ error: 'No se pudieron cargar los amigos.' });
  }
});

// Eliminar una amistad o solicitud: siempre se resuelve por IDs de cuenta, nunca por nombre ambiguo.
app.post('/api/friends/remove', friendRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const name = String((req.body || {}).name || '').trim();
  if (!name || name.length > 40) return res.status(400).json({ error: 'Jugador no válido.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const target = await client.query(
      'SELECT id FROM users WHERE lower(username) = lower($1) ORDER BY id LIMIT 2',
      [name]
    );
    if (target.rows.length !== 1) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'No se encontró una cuenta única para ese jugador.' });
    }
    const targetId = Number(target.rows[0].id);
    if (!Number.isSafeInteger(targetId) || targetId <= 0 || targetId === Number(auth.id)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'No puedes eliminar esa relación.' });
    }
    const removed = await removeFriendRelation(client, auth.id, targetId);
    await client.query('COMMIT');
    res.json({ success: true, removed: removed.rowCount || 0 });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
    res.status(500).json({ error: 'No se pudo eliminar la amistad.' });
  } finally {
    if (client) client.release();
  }
});

app.post('/api/friends/respond', friendRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const from = String((req.body || {}).from || '');
  const accept = !!(req.body || {}).accept;
  try {
    const sender = await pool.query(
      'SELECT id FROM users WHERE lower(username) = lower($1) ORDER BY id LIMIT 2',
      [from]
    );
    if (sender.rows.length !== 1) {
      return res.status(404).json({ error: 'No hay una cuenta única para esa solicitud.' });
    }
    const r = await pool.query(
      `UPDATE friend_requests SET status = $3
       WHERE from_user_id = $1 AND to_user_id = $2 AND status = 'enviada' RETURNING id`,
      [sender.rows[0].id, auth.id, accept ? 'aceptada' : 'rechazada']);
    if (!r.rows.length) return res.status(404).json({ error: 'No hay solicitud pendiente de ese jugador.' });
    res.json({ success: true, status: accept ? 'aceptada' : 'rechazada' });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo responder.' });
  }
});

// ========================================================
// CORREO: 💰 Bolsa de Oro por correos (solo cuentas verificadas)
// ========================================================
app.get('/api/mail', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  try {
    const u = await pool.query('SELECT gold, verified FROM users WHERE id = $1', [auth.id]);
    if (!u.rows.length) return res.status(404).json({ error: 'Cuenta no encontrada.' });
    const m = await pool.query(
      'SELECT id, subject, gold, claimed FROM mails WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50',
      [auth.id]
    );
    res.json({ gold: u.rows[0].gold | 0, verified: !!u.rows[0].verified, mails: m.rows });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cargar el correo.' });
  }
});

app.post('/api/mail/claim', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const id = Number((req.body || {}).id);
  if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Correo no válido.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    // Reclamo y abono forman una sola operación: nunca marcar como cobrado sin entregar el oro.
    const m = await client.query(
      'UPDATE mails SET claimed = true WHERE id = $1 AND user_id = $2 AND claimed = false RETURNING gold',
      [id, auth.id]
    );
    if (!m.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Ese correo ya fue reclamado o no existe.' });
    }
    const added = Number(m.rows[0].gold) || 0;
    const u = await client.query('UPDATE users SET gold = gold + $1 WHERE id = $2 RETURNING gold', [added, auth.id]);
    if (!u.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Cuenta no encontrada.' });
    }
    await client.query('COMMIT');
    return res.json({ success: true, added, gold: u.rows[0].gold });
  } catch (err) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) {}
    }
    return res.status(500).json({ error: 'No se pudo reclamar.' });
  } finally {
    if (client) client.release();
  }
});

// ========================================================
// DATOS DEL JUGADOR (logros y progreso del navegador, solo claves permitidas)
// ========================================================
const USER_DATA_KEYS = new Set(['cloneXit.achv95.v1', 'cloneXit.friends.v1', 'cloneXit.skills.v1', 'cloneXit.profileExtra.v1', 'cloneXit.stash.v1']);

app.get('/api/data/:key', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const key = String(req.params.key || '');
  if (!USER_DATA_KEYS.has(key)) return res.status(400).json({ error: 'Clave no permitida.' });
  try {
    const r = await pool.query('SELECT value, updated_at FROM user_data WHERE user_id = $1 AND data_key = $2', [auth.id, key]);
    res.json({ value: r.rows[0] ? r.rows[0].value : null, updatedAt: r.rows[0] ? r.rows[0].updated_at : null });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cargar.' });
  }
});

app.put('/api/data/:key', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const key = String(req.params.key || '');
  if (!USER_DATA_KEYS.has(key)) return res.status(400).json({ error: 'Clave no permitida.' });
  const value = (req.body || {}).value;
  if (value === undefined) return res.status(400).json({ error: 'Falta el valor.' });
  if (JSON.stringify(value).length > 200000) return res.status(413).json({ error: 'Datos demasiado grandes.' });
  try {
    await pool.query(
      `INSERT INTO user_data (user_id, data_key, value, updated_at) VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
       ON CONFLICT (user_id, data_key) DO UPDATE SET value = EXCLUDED.value, updated_at = CURRENT_TIMESTAMP`,
      [auth.id, key, JSON.stringify(value)]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo guardar.' });
  }
});

app.get('/api/health', (req, res) => {
  const ready = dbReady && !!process.env.DATABASE_URL;
  res.status(ready ? 200 : 503).json({
    status: ready ? 'online' : 'degraded',
    database: ready ? 'ready' : 'unavailable',
    reason: ready ? null : (dbInitError || 'db_not_configured'),
    game: 'Dead Horizon Multiplayer Server',
    time: new Date()
  });
});

// ========================================================
// 5. MULTIJUGADOR POR SALAS (WEBSOCKETS)
//    Cada jugador entra a una sala-mundo. Movimiento, disparos y chat
//    solo llegan a los jugadores de esa sala.
// ========================================================
const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });
const clients = new Map();   // ws -> { id, username, room }
const rooms = new Map();     // code -> { code, host, members: Set<ws>, spectators: Set<ws>, watchers: Set<ws>, started, createdAt }
const MAX_SPECTATORS = 10;
const MAX_ROOM = 8;
const RECONNECT_GRACE_MS = 45_000;
const globalHistory = []; // últimos 50 mensajes del chat global

function roomCode() {
  const chars = PLAYER_ID_ALPHABET;
  let c;
  do {
    c = 'CX-' + Array.from(crypto.randomBytes(4), (x) => chars[x % chars.length]).join('');
  } while (rooms.has(c));
  return c;
}

function sendTo(ws, data) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
}

function roomMembers(room, exclude = null) {
  return Array.from(room.members).filter((w) => w !== exclude).map((w) => clients.get(w)).filter(Boolean);
}

function broadcastRoom(room, data, exclude = null) {
  const payload = JSON.stringify(data);
  for (const w of room.members) {
    if (w !== exclude && w.readyState === WebSocket.OPEN) w.send(payload);
  }
}

function broadcastRoomUpdate(room) {
  const members = roomMembers(room);
  const names = members.map((p) => p.username);
  const hostMe = members.find((p) => p.id === room.host && !p.disconnectedAt);
  broadcastRoom(room, {
    type: 'room_update', code: room.code,
    host: hostMe ? hostMe.username : '',
    hostId: hostMe ? hostMe.id : null,
    players: names,
    state: buildRoomSnapshot(room, clients)
  });
}

function leaveRoom(ws) {
  const me = clients.get(ws);
  if (!me || !me.room) return;
  const room = rooms.get(me.room);
  me.room = null;
  if (!room) return;
  room.members.delete(ws);
  room.spectators.delete(ws);
  room.watchers.delete(ws);
  if (room.members.size === 0) {
    for (const w of Array.from(room.spectators)) {
      const c = clients.get(w);
      if (c) c.spectating = null;
      sendTo(w, { type: 'spectate_ended', reason: 'room_closed' });
    }
    room.spectators.clear();
    rooms.delete(room.code);
  } else {
    room.revision = (Number(room.revision) || 0) + 1;
    updateZombieStream(room);
    room.host = electRoomHost(room, clients, room.host);
    broadcastRoom(room, { type: 'player_left', id: me.id });
    sendSpectators(room, { type: 'player_left', id: me.id });
    broadcastRoomUpdate(room);
  }
}

function roomPlayers(room) {
  return roomMembers(room).map((p) => ({
    id: p.id, username: p.username,
    x: Number.isFinite(p.x) ? p.x : 0,
    y: Number.isFinite(p.y) ? p.y : 0,
    z: Number.isFinite(p.z) ? p.z : 16,
    yaw: Number.isFinite(p.yaw) ? p.yaw : 0,
    action: 'idle',
    health: typeof p.health === 'number' ? p.health : 100,
    connected: !p.disconnectedAt
  }));
}

// ---------- modo espectador ----------
// spectators: cuentas que ven la partida desde fuera (no cuentan como jugadores).
// watchers: quienes necesitan ver los infectados del otro jugador (espectadores y jugadores caídos).
function sendSpectators(room, data) {
  if (!room || !room.spectators || room.spectators.size === 0) return;
  const payload = JSON.stringify(data);
  for (const w of room.spectators) if (w.readyState === WebSocket.OPEN) w.send(payload);
}

function updateZombieStream(room) {
  const on = room.watchers.size > 0;
  if (room._stream === on) return;
  room._stream = on;
  broadcastRoom(room, { type: 'spec_stream', on });
}

function stopSpectating(ws, reason = 'stop', notify = true) {
  const me = clients.get(ws);
  if (!me || !me.spectating) return;
  const room = rooms.get(me.spectating);
  me.spectating = null;
  if (room) {
    room.spectators.delete(ws);
    room.watchers.delete(ws);
    updateZombieStream(room);
  }
  if (notify) sendTo(ws, { type: 'spectate_ended', reason });
}

function joinRoom(ws, room) {
  const me = clients.get(ws);
  if (!me || !room || rooms.get(room.code) !== room) return false;
  // Repetir la entrada a la misma sala no debe borrar la sala si el jugador era el último miembro.
  if (me.room === room.code && room.members.has(ws)) {
    const players = roomPlayers(room);
    const hostMe = roomMembers(room).find((p) => p.id === room.host);
    const snapshot = buildRoomSnapshot(room, clients);
    sendTo(ws, { type: 'room_joined', code: room.code, host: hostMe ? hostMe.username : me.username, hostId: room.host, players: players.map((p) => p.username), selfId: me.id, state: snapshot });
    sendTo(ws, { type: 'init', selfId: me.id, players: players.filter((p) => p.id !== me.id), room: snapshot });
    return true;
  }
  leaveRoom(ws);
  // Si la salida anterior cerró esta misma sala, nunca insertar en una referencia huérfana.
  if (rooms.get(room.code) !== room) return false;
  room.members.add(ws);
  me.room = room.code;
  me.roomJoinedAt = Date.now();
  me.disconnectedAt = null;
  if (!Number.isSafeInteger(room.revision)) room.revision = 0;
  room.revision += 1;
  const players = roomPlayers(room);
  const hostMe = roomMembers(room).find((p) => p.id === room.host);
  const snapshot = buildRoomSnapshot(room, clients);
  sendTo(ws, { type: 'room_joined', code: room.code, host: hostMe ? hostMe.username : me.username, hostId: room.host, players: players.map((p) => p.username), selfId: me.id, state: snapshot });
  sendTo(ws, { type: 'init', selfId: me.id, players: players.filter((p) => p.id !== me.id), room: snapshot });
  const joinedPayload = { type: 'player_joined', player: {
    id: me.id, username: me.username,
    x: Number.isFinite(me.x) ? me.x : 0,
    y: Number.isFinite(me.y) ? me.y : 0,
    z: Number.isFinite(me.z) ? me.z : 16,
    yaw: Number.isFinite(me.yaw) ? me.yaw : 0,
    action: 'idle',
    health: Number.isFinite(me.health) ? Math.max(0, Math.min(100, me.health)) : 100,
    seq: Number.isSafeInteger(me.stateSeq) ? me.stateSeq : 0,
    connected: true
  } };
  broadcastRoom(room, joinedPayload, ws);
  sendSpectators(room, joinedPayload);
  if (room.watchers.size > 0) sendTo(ws, { type: 'spec_stream', on: true });
  broadcastRoomUpdate(room);
  return true;
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  const id = 'p_' + crypto.randomBytes(4).toString('hex');
  clients.set(ws, { id, username: 'Superviviente', room: null, friends: new Set(), x: 0, y: 0, z: 16, yaw: 0 });
  sendTo(ws, { type: 'init', selfId: id, players: [] });

  ws.on('message', async (message) => {
    let msg;
    try { msg = JSON.parse(message); } catch (e) { return; }
    const me = clients.get(ws);
    if (!me) return;
    if (!me.joined && msg.type !== 'join' && msg.type !== 'ping') return;

    if (msg.type === 'join') {
      // Una conexión solo puede fijar su identidad una vez.
      if (me.joined) return;
      const suppliedToken = String(msg.token || '').trim();
      if (suppliedToken) {
        try {
          if (!dbReady) throw new Error('Database unavailable');
          const identity = await resolveSocketIdentity(suppliedToken, {
            verify: (token) => jwt.verify(token, JWT_SECRET),
            findUser: async (accountId) => {
              const result = await pool.query(
                'SELECT id, username FROM users WHERE id = $1 LIMIT 1',
                [accountId]
              );
              return result.rows[0] || null;
            }
          });
          if (clients.get(ws) !== me || ws.readyState !== WebSocket.OPEN) return;
          me.accountId = identity.accountId;
          me.username = identity.username;
          me.authenticated = true;
        } catch (e) {
          sendTo(ws, { type: 'auth_error', error: 'Sesión no válida. Vuelve a iniciar sesión.' });
          ws.close(4001, 'Invalid authentication');
          return;
        }
      } else {
        // Los invitados no pueden elegir el nombre de una cuenta existente.
        me.username = 'Invitado_' + me.id.slice(-6);
        me.authenticated = false;
      }
      me.joined = true;
      me.avatar = String(msg.avatar || me.avatar || '').slice(0, 16);
      const resumed = me.authenticated
        ? rebindDisconnectedSession({ socket: ws, client: me, clients, rooms, now: Date.now() })
        : null;
      sendTo(ws, { type: 'global_history', messages: globalHistory });
      if (resumed && resumed.room) {
        const room = resumed.room;
        const snapshot = buildRoomSnapshot(room, clients);
        const players = roomPlayers(room);
        const hostMe = roomMembers(room).find((p) => p.id === room.host && !p.disconnectedAt);
        sendTo(ws, { type: 'room_joined', code: room.code, host: hostMe ? hostMe.username : '', hostId: room.host, players: players.map((p) => p.username), selfId: me.id, resumed: true, state: snapshot });
        sendTo(ws, { type: 'init', selfId: me.id, players: players.filter((p) => p.id !== me.id), room: snapshot });
        broadcastRoom(room, { type: 'player_reconnected', id: me.id, username: me.username, state: snapshot }, ws);
        broadcastRoomUpdate(room);
      }
      return;
    }

    // ---------- chat global ----------
    if (msg.type === 'global_chat') {
      const text = String(msg.text || '').trim().slice(0, 200);
      if (!text) return;
      const entry = { username: me.username, avatar: me.avatar, text, ts: Date.now() };
      globalHistory.push(entry);
      if (globalHistory.length > 50) globalHistory.shift();
      const payload = JSON.stringify({ type: 'global_chat', ...entry });
      for (const w of clients.keys()) {
        if (w.readyState === WebSocket.OPEN) w.send(payload);
      }
      return;
    }

    // ---------- mensajes privados (guardados; notifican si está conectado) ----------
    if (msg.type === 'dm') {
      if (!me.authenticated || !Number.isSafeInteger(Number(me.accountId))) {
        return sendTo(ws, { type: 'dm_error', error: 'Inicia sesión para enviar mensajes privados.' });
      }
      const to = String(msg.to || '').trim().slice(0, 40);
      const text = String(msg.text || '').trim().slice(0, 300);
      if (!to || !text) return;
      let recipient;
      try {
        const lookup = await pool.query(
          'SELECT id, username FROM users WHERE lower(username) = lower($1) LIMIT 2',
          [to]
        );
        if (lookup.rows.length !== 1) {
          return sendTo(ws, { type: 'dm_error', error: lookup.rows.length ? 'El nombre del destinatario no es único.' : 'No existe ese jugador.' });
        }
        recipient = lookup.rows[0];
        if (Number(recipient.id) === Number(me.accountId)) {
          return sendTo(ws, { type: 'dm_error', error: 'No puedes escribirte a ti mismo.' });
        }
        await pool.query(
          'INSERT INTO direct_messages (from_user_id, to_user_id, from_name, to_name, text) VALUES ($1, $2, $3, $4, $5)',
          [me.accountId, recipient.id, me.username, recipient.username, text]
        );
      } catch (err) {
        return sendTo(ws, { type: 'dm_error', error: 'No se pudo guardar el mensaje.' });
      }
      const entry = { type: 'dm', from: me.username, avatar: me.avatar, to: recipient.username, text, ts: Date.now() };
      let delivered = false;
      for (const [w, c] of clients) {
        if (Number(c.accountId) === Number(recipient.id) && c.authenticated && w.readyState === WebSocket.OPEN) {
          w.send(JSON.stringify(entry));
          delivered = true;
        }
      }
      sendTo(ws, { ...entry, delivered });
      return;
    }

    if (msg.type === 'dm_history') {
      const other = String(msg.with || '').trim().slice(0, 40);
      if (!me.authenticated || !other || !process.env.DATABASE_URL) {
        return sendTo(ws, { type: 'dm_history', with: other, messages: [] });
      }
      try {
        const lookup = await pool.query(
          'SELECT id, username FROM users WHERE lower(username) = lower($1) LIMIT 2',
          [other]
        );
        if (lookup.rows.length !== 1) {
          return sendTo(ws, { type: 'dm_error', error: 'No se encontró una cuenta única para esa conversación.' });
        }
        const otherId = Number(lookup.rows[0].id);
        const r = await pool.query(
          `SELECT from_name, to_name, text, created_at FROM direct_messages
           WHERE (from_user_id = $1 AND to_user_id = $2)
              OR (from_user_id = $2 AND to_user_id = $1)
           ORDER BY created_at DESC LIMIT 50`,
          [me.accountId, otherId]
        );
        sendTo(ws, { type: 'dm_history', with: other, messages: r.rows.reverse().map((x) => ({
          from: x.from_name, to: x.to_name, text: x.text, ts: new Date(x.created_at).getTime()
        })) });
      } catch (err) {
        sendTo(ws, { type: 'dm_error', error: 'No se pudo cargar la conversación.' });
      }
      return;
    }

    if (msg.type === 'room_list') {
      const list = Array.from(rooms.values())
        .filter((r) => r.members.size > 0)
        .map((r) => ({ code: r.code, count: r.members.size, names: roomMembers(r).map((p) => p.username).slice(0, 8) }));
      sendTo(ws, { type: 'room_list', rooms: list });
      return;
    }

    if (msg.type === 'room_create') {
      const room = { code: roomCode(), host: me.id, members: new Set(), spectators: new Set(), watchers: new Set(), started: false, revision: 1, zombies: [], zombieSeq: 0, zombieUpdatedAt: 0, createdAt: Date.now() };
      rooms.set(room.code, room);
      joinRoom(ws, room);
      return;
    }

    if (msg.type === 'room_join') {
      const code = String(msg.code || '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) return sendTo(ws, { type: 'room_error', error: 'Esa sala no existe o ya se cerró.' });
      const admission = checkRoomAdmission(
        Array.from(room.members, (memberWs) => [memberWs, clients.get(memberWs)]),
        { socket: ws, accountId: me.accountId, authenticated: me.authenticated },
        MAX_ROOM
      );
      if (admission.reason === 'duplicate_account') {
        return sendTo(ws, { type: 'room_error', error: 'Esta cuenta ya tiene una sesión dentro de esa sala.' });
      }
      if (admission.reason === 'full') return sendTo(ws, { type: 'room_error', error: 'La sala está llena.' });
      if (!joinRoom(ws, room)) return sendTo(ws, { type: 'room_error', error: 'La sala cambió mientras intentabas entrar. Actualiza la lista.' });
      return;
    }

    if (msg.type === 'room_leave') {
      leaveRoom(ws);
      sendTo(ws, { type: 'room_left' });
      return;
    }

    // ---------- ver la partida de un amigo en vivo ----------
    // Lista de amigos del jugador (solo nombres): sirve para decidir quién puede verle la partida
    if (msg.type === 'set_friends') {
      const names = Array.isArray(msg.names) ? msg.names : [];
      me.friends = new Set(names.slice(0, 300).map((n) => String(n || '').trim().toLowerCase()).filter(Boolean));
      return;
    }

    if (msg.type === 'spectate_friend') {
      const wanted = String(msg.target || '').trim().toLowerCase();
      if (!wanted) return;
      if (!me.authenticated || !Number.isSafeInteger(Number(me.accountId))) {
        return sendTo(ws, { type: 'spectate_error', error: 'Inicia sesión para usar el modo espectador.' });
      }
      if (wanted === me.username.toLowerCase()) return sendTo(ws, { type: 'spectate_error', error: 'No puedes verte a ti mismo.' });
      const matches = [];
      for (const [w, c] of clients) {
        if (w !== ws && c.username.toLowerCase() === wanted && c.room && c.authenticated) matches.push([w, c]);
      }
      if (matches.length !== 1) {
        return sendTo(ws, { type: 'spectate_error', error: matches.length ? 'Hay varias cuentas con ese nombre; no se puede identificar al jugador.' : 'Ese jugador no está en una partida ahora.' });
      }
      const [targetWs, target] = matches[0];
      const troom = rooms.get(target.room);
      if (!troom) return sendTo(ws, { type: 'spectate_error', error: 'Ese jugador no está en una partida ahora.' });
      // La autorización se consulta en la base de datos; no se confía en la lista enviada por el navegador.
      try {
        const friendship = await pool.query(
          `SELECT 1 FROM friend_requests
           WHERE status = 'aceptada'
             AND ((from_user_id = $1 AND to_user_id = $2)
               OR (from_user_id = $2 AND to_user_id = $1))
           LIMIT 1`,
          [target.accountId, me.accountId]
        );
        if (!friendship.rows.length) {
          return sendTo(ws, { type: 'spectate_error', error: 'Solo puedes ver partidas de jugadores que sean tus amigos.' });
        }
        // Revalidar ambos sockets después del await para no adjuntar conexiones cerradas o movidas.
        if (clients.get(ws) !== me || ws.readyState !== WebSocket.OPEN ||
            clients.get(targetWs) !== target || target.room !== troom.code ||
            rooms.get(troom.code) !== troom) return;
      } catch (err) {
        return sendTo(ws, { type: 'spectate_error', error: 'No se pudo verificar la amistad.' });
      }
      if (!troom.started) return sendTo(ws, { type: 'spectate_error', error: 'Su partida todavía no empezó.' });
      if (troom.spectators.size >= MAX_SPECTATORS) return sendTo(ws, { type: 'spectate_error', error: 'Ya hay demasiados espectadores en esa partida.' });
      stopSpectating(ws, 'switch', false);
      leaveRoom(ws);
      troom.spectators.add(ws);
      troom.watchers.add(ws);
      me.spectating = troom.code;
      sendTo(ws, { type: 'spectate_started', code: troom.code, target: target.username, targetId: target.id, players: roomPlayers(troom) });
      sendTo(targetWs, { type: 'spectated_by', username: me.username });
      updateZombieStream(troom);
      return;
    }

    if (msg.type === 'spectate_stop') {
      stopSpectating(ws, 'stop');
      return;
    }

    const room = me.room ? rooms.get(me.room) : null;
    if (!room) return; // sin sala no hay sincronización

    // Solo el anfitrión puede publicar el estado autoritativo de infectados.
    // El servidor valida y conserva la última instantánea para entradas y reconexiones.
    if (msg.type === 'zombie_state') {
      const accepted = acceptHostZombieSnapshot(room, me.id, msg.z, Date.now());
      if (!accepted) return;
      broadcastRoom(room, {
        type: 'zombie_state', hostId: me.id, seq: accepted.seq, z: accepted.zombies
      }, ws);
      return;
    }

    // Un jugador caído pide ver los infectados del compañero al que observa
    if (msg.type === 'spec_watch') {
      if (msg.on) room.watchers.add(ws); else room.watchers.delete(ws);
      updateZombieStream(room);
      return;
    }

    // Instantánea de infectados cercanos (solo se reenvía a quien la pidió)
    if (msg.type === 'spec_zombies') {
      if (!room.watchers.size || !Array.isArray(msg.z)) return;
      const payload = JSON.stringify({ type: 'spec_zombies', id: me.id, z: msg.z.slice(0, 40) });
      for (const w of room.watchers) if (w !== ws && w.readyState === WebSocket.OPEN) w.send(payload);
      return;
    }

    // Iniciar partida: avisa a todos los de la sala (aunque sea un solo jugador)
    if (msg.type === 'room_start') {
      if (room.host !== me.id || me.disconnectedAt) {
        return sendTo(ws, { type: 'room_error', error: 'Solo el anfitrión actual puede iniciar la partida.' });
      }
      room.started = true;
      room.revision = (Number(room.revision) || 0) + 1;
      const state = buildRoomSnapshot(room, clients);
      broadcastRoom(room, { type: 'room_started', code: room.code, by: me.username, members: roomMembers(room).map((p) => p.username), state });
      return;
    }

    if (msg.type === 'move') {
      const coords = [msg.x, msg.y, msg.z, msg.yaw];
      if (!coords.every((v) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 100000)) return;
      me.x = msg.x; me.y = msg.y; me.z = msg.z; me.yaw = msg.yaw;
      me.stateSeq = Number.isSafeInteger(me.stateSeq) ? me.stateSeq + 1 : 1;
      if (typeof msg.health === 'number' && Number.isFinite(msg.health)) me.health = Math.max(0, Math.min(100, msg.health));
      const action = typeof msg.action === 'string' ? msg.action.slice(0, 24) : 'idle';
      const movedPayload = { type: 'player_moved', id: me.id, seq: me.stateSeq, x: me.x, y: me.y, z: me.z, yaw: me.yaw, action, health: me.health };
      broadcastRoom(room, movedPayload, ws);
      sendSpectators(room, movedPayload);
      return;
    }

    if (msg.type === 'shoot') {
      const validVector = (v) => v && typeof v === 'object' &&
        ['x', 'y', 'z'].every((k) => typeof v[k] === 'number' && Number.isFinite(v[k]) && Math.abs(v[k]) <= 100000);
      if (!validVector(msg.origin) || !validVector(msg.direction)) return;
      broadcastRoom(room, {
        type: 'player_shoot', id: me.id, origin: msg.origin,
        direction: msg.direction, weapon: String(msg.weapon || '').slice(0, 40)
      }, ws);
      return;
    }

    // Clanes: chat y aviso de guerra llegan a todos los jugadores conectados
    if (msg.type === 'clan_chat') {
      // solo llega a los miembros del mismo clan (según la base de datos)
      let allowed = new Set();
      try {
        if (process.env.DATABASE_URL && me.accountId) {
          const r = await pool.query(
            `SELECT u.username FROM clan_members m
             JOIN clan_members m2 ON m2.clan_id = m.clan_id
             JOIN users u ON u.id = m2.user_id
             WHERE m.user_id = $1`, [me.accountId]);
          allowed = new Set(r.rows.map((x) => String(x.username).toLowerCase()));
        }
      } catch (e) { /* sin clan */ }
      if (!allowed.size) return;
      const out = JSON.stringify({ ...msg, from: me.username, user: me.username });
      for (const [w, c] of clients) {
        if (w !== ws && w.readyState === WebSocket.OPEN && allowed.has(String(c.username).toLowerCase())) w.send(out);
      }
      return;
    }
    if (msg.type === 'clan_war_start') {
      const out = JSON.stringify({ ...msg, user: me.username });
      for (const w of clients.keys()) if (w !== ws && w.readyState === WebSocket.OPEN) w.send(out);
      return;
    }
    // Logros públicos: se reenvían a la sala
    if (msg.type === 'achievements') {
      const vr = me.room ? rooms.get(me.room) : null;
      if (vr) broadcastRoom(vr, { type: 'achievements', from: me.username, payload: msg.payload }, ws);
      return;
    }

    // Invitaciones de dúo: el servidor valida amistad y presencia en la misma sala.
    if (msg.type === 'duo_invite') {
      const room = me.room ? rooms.get(me.room) : null;
      if (!me.authenticated || !room || !dbReady) {
        sendTo(ws, { type: 'duo_invite_error', error: 'Debes estar conectado a una sala con tu cuenta para invitar.' });
        return;
      }
      const recipient = findUniqueSocketRecipient(
        Array.from(room.members, (memberWs) => [memberWs, clients.get(memberWs)]),
        { sender: ws, targetUsername: String(msg.to || ''), openState: WebSocket.OPEN }
      );
      if (!recipient) {
        sendTo(ws, { type: 'duo_invite_error', error: 'Ese amigo no está conectado en esta sala.' });
        return;
      }
      const [targetWs, target] = recipient;
      if (!target.authenticated || !Number.isSafeInteger(Number(target.accountId))) {
        sendTo(ws, { type: 'duo_invite_error', error: 'El amigo debe entrar con su cuenta.' });
        return;
      }
      try {
        const friendship = await pool.query(
          `SELECT id FROM friend_requests
           WHERE status = 'aceptada'
             AND ((from_user_id = $1 AND to_user_id = $2)
               OR (from_user_id = $2 AND to_user_id = $1))
           LIMIT 1`,
          [me.accountId, target.accountId]
        );
        if (!friendship.rows.length) {
          sendTo(ws, { type: 'duo_invite_error', error: 'Solo puedes invitar a amigos que hayan aceptado tu solicitud.' });
          return;
        }
        if (clients.get(ws) !== me || clients.get(targetWs) !== target ||
            ws.readyState !== WebSocket.OPEN || targetWs.readyState !== WebSocket.OPEN ||
            me.room !== target.room) return;
        sendTo(targetWs, {
          type: 'duo_invite',
          from: me.username,
          to: target.username,
          accepted: !!msg.accepted
        });
      } catch (_) {
        sendTo(ws, { type: 'duo_invite_error', error: 'No se pudo validar la amistad. Inténtalo de nuevo.' });
      }
      return;
    }

    // Chat de voz (WebRTC): solo se reenvía la señalización entre jugadores de la MISMA sala
    if (msg.type === 'rtc_signal') {
      const vroom = me.room ? rooms.get(me.room) : null;
      if (!vroom) return;
      if (JSON.stringify(msg.data || {}).length > 8000) return;
      const recipient = findUniqueSocketRecipient(
        Array.from(vroom.members, (w) => [w, clients.get(w)]),
        {
          sender: ws,
          targetId: String(msg.toId || ''),
          targetUsername: String(msg.to || ''),
          openState: WebSocket.OPEN
        }
      );
      if (!recipient) return;
      const [targetWs] = recipient;
      sendTo(targetWs, { type: 'rtc_signal', from: me.username, fromId: me.id, data: msg.data });
      return;
    }

    // Regalos de inventario: solo el destinatario de esta misma sala los recibe.
    if (msg.type === 'ammo_gift' || msg.type === 'heal_gift') {
      const targetId = typeof msg.targetId === 'string' ? msg.targetId.slice(0, 80) : '';
      const targetWs = Array.from(room.members).find((memberWs) => {
        const member = clients.get(memberWs);
        return member && member.id === targetId && !member.disconnectedAt;
      });
      if (!targetWs || targetWs === ws) return;
      if (msg.type === 'ammo_gift') {
        const ammoType = ['ammo_pistol', 'ammo_rifle'].includes(msg.ammoType) ? msg.ammoType : null;
        const qty = Number(msg.qty);
        const allowedQty = ammoType === 'ammo_pistol' ? 8 : ammoType === 'ammo_rifle' ? 15 : 0;
        if (!ammoType || qty !== allowedQty) return;
        sendTo(targetWs, { type: 'ammo_gift', id: me.id, from: me.username, ammoType, qty });
      } else {
        const hp = Number(msg.hp);
        if (hp !== 30 && hp !== 65) return;
        sendTo(targetWs, { type: 'heal_gift', id: me.id, from: me.username, hp });
      }
      return;
    }

    // Avisos visuales y tácticos: se reenvían al resto de la sala.
    if (['beacon_flare','radar_ping','tactical_ping','team_emote','vehicle_horn','zombie_eliminated'].includes(msg.type)) {
      broadcastRoom(room, { ...msg, id: me.id, username: me.username }, ws);
      return;
    }

    // Revivir compañeros caídos
    if (msg.type === 'set_profile') {
      me.avatar = String(msg.avatar || '').slice(0, 16);
      return;
    }
    if (msg.type === 'revive_downed' || msg.type === 'revive_up') {
      broadcastRoom(room, { type: msg.type, id: me.id, username: me.username, x: Number(msg.x) || 0, z: Number(msg.z) || 0 }, ws);
      return;
    }
    if (msg.type === 'revive_do') {
      const target = roomMembers(room).find((p) => p.username === String(msg.target || ''));
      if (!target) return;
      for (const w of room.members) {
        if (clients.get(w) === target) sendTo(w, { type: 'revive_do', by: me.username });
      }
      broadcastRoom(room, { type: 'revive_up', id: target.id, username: target.username }, ws);
      return;
    }

    if (msg.type === 'chat') {
      const text = String(msg.text || '').trim().slice(0, 120);
      if (!text) return;
      broadcastRoom(room, { type: 'chat_msg', id: me.id, username: me.username, avatar: me.avatar, text });
      return;
    }
  });

  ws.on('close', () => {
    const disconnected = clients.get(ws);
    stopSpectating(ws, 'close', false);
    if (disconnected && disconnected.authenticated && disconnected.room) {
      const room = rooms.get(disconnected.room);
      if (room && room.members.has(ws)) {
        disconnected.disconnectedAt = Date.now();
        room.watchers.delete(ws);
        disconnected.reconnectTimer = setTimeout(() => {
          if (clients.get(ws) !== disconnected || !disconnected.disconnectedAt) return;
          leaveRoom(ws);
          clients.delete(ws);
        }, RECONNECT_GRACE_MS);
        disconnected.reconnectTimer.unref?.();
        room.host = electRoomHost(room, clients, room.host);
        room.revision = (Number(room.revision) || 0) + 1;
        broadcastRoom(room, { type: 'player_disconnected', id: disconnected.id, username: disconnected.username, reconnectWindowMs: RECONNECT_GRACE_MS });
        broadcastRoomUpdate(room);
        return;
      }
    }
    leaveRoom(ws);
    clients.delete(ws);
  });
});

server.listen(port, () => {
  console.log(`Servidor Multijugador y API Dead Horizon activo en puerto ${port}`);
});
