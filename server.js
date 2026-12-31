const express = require('express');
const { createRateLimiter } = require('./server-rate-limit.cjs');
const { MAX_COIN_BALANCE, safeCoinCredit, getShopPrice } = require('./shop-economy.cjs');
const { validateCurrencySpend } = require('./server-currency.cjs');
const { SHOP_PRICES, SHOP_BANNERS, getPublicShopCatalog } = require('./shop-catalog.cjs');
const { validateTelemetryEvent } = require('./telemetry-guard.cjs');
const { normalizeRoomOptions } = require('./room-options.cjs');
const { validateLeaderboardSubmission, validateCloudSave } = require('./server-input-guards.cjs');
const { normalizeSaveTimestamp } = require('./server-save-timestamp.cjs');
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
const { requireSocketToken, resolveSocketIdentity } = require('./server-ws-auth.cjs');
const { findUniqueSocketRecipient } = require('./server-ws-routing.cjs');
const { checkRoomAdmission } = require('./server-ws-room.cjs');
const { createSocketRateLimiter } = require('./server-ws-rate-limit.cjs');
const { MAX_PLAYERS, activePlayers, fitsWithinLimit } = require('./server-capacity.cjs');
const { rebindDisconnectedSession, electRoomHost, buildRoomSnapshot } = require('./server-ws-session.cjs');
const { acceptHostZombieSnapshot, sanitizeZombieSnapshot } = require('./server-ws-zombies.cjs');
const { removeFriendRelation } = require('./server-friend-relations.cjs');
const { normalizeMatchLedger, mergeMatchLedgers, aggregateMatchLedger } = require('./server-match-ledger.cjs');
const { saveMatchLedger } = require('./server-match-ledger-store.cjs');
const { findAuthUser } = require('./server-auth-lookup.cjs');
const { listFriendRelations } = require('./server-friends-query.cjs');
const { transferClanLeadership } = require('./server-clan-leave.cjs');
const { markPlayerDowned, clearPlayerDowned, canRevivePlayer } = require('./server-revive.cjs');
const { duplicateFriendRequestMessage } = require('./server-friend-request-state.cjs');
const { validateFriendResponse } = require('./server-friend-response.cjs');
const { saveIdentityClaims } = require('./server-identity-claims.cjs');
const { verificationEmail, accountRestrictionEmail, restrictionLoginMessage } = require('./server-email-templates.cjs');
require('dotenv').config();

const app = express();
app.set('trust proxy', 1); // Render está detrás de un proxy HTTPS.
const apiRateLimit = createRateLimiter({ windowMs: 60_000, max: 300 });
const authRateLimit = createRateLimiter({ windowMs: 15 * 60_000, max: 12 });
const developerLoginRateLimit = createRateLimiter({ windowMs: 15 * 60_000, max: 5 });
const friendRateLimit = createRateLimiter({ windowMs: 60_000, max: 30 });
const clanRateLimit = createRateLimiter({ windowMs: 60_000, max: 15 });
const saveRateLimit = createRateLimiter({ windowMs: 60_000, max: 90 });
// El ranking se limita por cuenta autenticada para no penalizar a varias cuentas
// que comparten una misma IP (por ejemplo, en una red doméstica).
const leaderboardRateLimit = createRateLimiter({
  windowMs: 60_000,
  max: 5,
  keyGenerator: (req) => {
    const match = (req.headers.authorization || '').match(/^Bearer (.+)$/);
    if (match) {
      try {
        const identity = jwt.verify(match[1], JWT_SECRET);
        const id = Number(identity.id);
        if (Number.isSafeInteger(id) && id > 0) return `leaderboard:account:${id}`;
      } catch (_) {}
    }
    return `leaderboard:unauthenticated:${req.ip || req.socket?.remoteAddress || 'unknown'}`;
  }
});
const economyRateLimit = createRateLimiter({ windowMs: 60_000, max: 30 });
const telemetryRateLimit = createRateLimiter({ windowMs: 60_000, max: 60 });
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
app.use('/api/', apiRateLimit);

app.post('/api/telemetry', telemetryRateLimit, (req, res) => {
  const result = validateTelemetryEvent(req.body);
  if (!result.ok) return res.status(400).json({ error: result.error });
  // Solo eventos y métricas agregables; nunca se registra cuenta, IP, texto libre ni contenido del juego.
  console.info('[telemetry]', JSON.stringify(result.data));
  return res.status(204).end();
}); // las partidas guardadas pueden pesar más de 100 KB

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
      ALTER TABLE users ADD COLUMN IF NOT EXISTS suspended_until TIMESTAMPTZ;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS xp INTEGER DEFAULT 0;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS kills INTEGER DEFAULT 0;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS matches INTEGER DEFAULT 0;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS victories INTEGER DEFAULT 0;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS badge VARCHAR(30) DEFAULT 'verified';
      CREATE TABLE IF NOT EXISTS reward_claims (
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        claim_key VARCHAR(80) NOT NULL,
        amount INTEGER NOT NULL,
        claimed_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, claim_key)
      );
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
      ALTER TABLE users ADD COLUMN IF NOT EXISTS banned BOOLEAN DEFAULT false;
      CREATE TABLE IF NOT EXISTS events (
        id SERIAL PRIMARY KEY,
        title VARCHAR(120) NOT NULL,
        description VARCHAR(300) DEFAULT '',
        gold INTEGER DEFAULT 0,
        starts_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        ends_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      );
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
const SUPPORT_EMAIL = process.env.SUPPORT_EMAIL || 'yuki93@muse.ai';

async function sendMail({ to, subject, html, text }) {
  if (RESEND_API_KEY) {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json', 'Accept-Language': 'es' },
      body: JSON.stringify({ from: MAIL_FROM, reply_to: SUPPORT_EMAIL, to: [to], subject, html, text })
    });
    if (!r.ok) {
      const txt = await r.text();
      throw new Error(`Resend ${r.status}: ${txt.slice(0, 200)}`);
    }
    return;
  }
  await mailer.sendMail({ from: `"Dead Horizon" <${process.env.GMAIL_USER}>`, replyTo: SUPPORT_EMAIL, to, subject, html, text });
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
  const mail = verificationEmail({ username: user.username, link, supportEmail: SUPPORT_EMAIL });
  await sendMail({ to: user.email, ...mail });
}

function verifyPage(res, status, title, message) {
  res.status(status).type('html').send(`<!doctype html>
<html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<title>${escapeHtml(title)} · Dead Horizon</title></head>
<body style="margin:0;background:#07090b;color:#eef3ec;font-family:Arial,Helvetica,sans-serif;">
<main style="max-width:560px;margin:48px auto;padding:28px;background:#10151a;border:1px solid #3a3f35;border-radius:12px;text-align:center;box-sizing:border-box;">
<p style="margin:0 0 10px;font-size:12px;font-weight:bold;letter-spacing:3px;color:#ffd453;">DEAD HORIZON</p>
<h1 style="margin:0 0 16px;font-size:28px;line-height:34px;color:#ffd453;">${escapeHtml(title)}</h1>
<p style="margin:0 0 24px;font-size:16px;line-height:24px;">${escapeHtml(message)}</p>
<p style="margin:0;"><a href="${escapeHtml(GAME_URL)}" style="display:inline-block;background:#ffd453;color:#14100a;padding:13px 22px;border-radius:6px;font-weight:bold;text-decoration:none;">VOLVER A DEAD HORIZON</a></p>
<p style="margin:22px 0 0;font-size:13px;color:#aeb9ab;">¿Necesitas ayuda? <a href="mailto:${escapeHtml(SUPPORT_EMAIL)}" style="color:#ffd453;">${escapeHtml(SUPPORT_EMAIL)}</a></p>
</main></body></html>`);
}

// ========================================================
// 4. RUTAS REST: AUTENTICACIÓN, GITHUB, RANKINGS, CLANES
// ========================================================

const newPlayerId = () => createNextPlayerId(pool);

const WELCOME_BG = 'https://dead-horizon-web.onrender.com/assets/lobby-official.jpg';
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
            <p style="margin:0;font-size:12px;line-height:18px;color:#9a9a9a;letter-spacing:1px;">DEAD HORIZON</p>
          </td>
        </tr>
      </table>
    </td>
  </tr>
</table>`;
  await sendMail({
    to: user.email,
    subject: `¡Bienvenido al apocalipsis, ${user.username}! · Dead Horizon`,
    html,
    text: `¡Bienvenido al apocalipsis, ${user.username}!\n\nTu registro quedó listo. Tu ID de jugador es ${user.player_id}; es único, permanente y puedes compartirlo con tus amigos para que te agreguen.\n\nRevisa tu correo y verifica tu cuenta para guardar tu progreso. Después elige tu calidad gráfica y tu personaje, reúne suministros y llega al punto de extracción antes del anochecer.\n\nCanal oficial y actualizaciones: ${WHATSAPP_CANAL}\n\nBuena suerte. La vas a necesitar.\nEquipo de Dead Horizon`
  });
}

// Excepción autorizada por Yumi solo para la web de pruebas. El Origin no es
// autenticación por sí solo: el acceso desarrollador además exige la clave de
// servidor y una cuenta de prueba existente permitida por id.
const TEST_WEB_ORIGIN = 'https://dead-horizon-web-test.onrender.com';
const DEVELOPER_ACCOUNT_IDS = new Set([11, 12, 13]);
const isTestWebOrigin = (req) => String(req.headers.origin || '') === TEST_WEB_ORIGIN;
function developerKeyMatches(candidate) {
  const configured = String(process.env.DH_DEVELOPER_LOGIN_KEY || '');
  if (configured.length < 32) return false;
  const expected = crypto.createHash('sha256').update(configured).digest();
  const received = crypto.createHash('sha256').update(String(candidate || '')).digest();
  return crypto.timingSafeEqual(expected, received);
}

// Registro con Gmail: crea la cuenta NO verificada y envía el correo
app.post('/api/auth/register', authRateLimit, async (req, res) => {
  const body = req.body || {};
  const email = String(body.email || '').trim().toLowerCase();
  const handle = String(body.handle || '').trim();
  const nick = String(body.username || '').trim();
  const password = String(body.password || '');
  const NAME_OK = /^[A-Za-z0-9_.-]{3,16}$/;
  const fromTestWeb = isTestWebOrigin(req);
  const EMAIL_OK = fromTestWeb
    ? /^(?:[a-z0-9._%+-]{6,64}@(gmail|googlemail)\.com|[a-z0-9._%+-]{3,64}@muse\.ai)$/
    : /^[a-z0-9._%+-]{6,64}@(gmail|googlemail)\.com$/;
  if (!email || !handle || !nick || !password) {
    return res.status(400).json({ error: fromTestWeb ? 'Faltan campos: correo, User, Apodo y contraseña.' : 'Faltan campos: Gmail, User, Apodo y contraseña.' });
  }
  if (!EMAIL_OK.test(email)) {
    return res.status(400).json({ error: fromTestWeb ? 'Escribe un Gmail o un correo Muse válido.' : 'Escribe un Gmail válido.' });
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
      'SELECT email, handle, username FROM users WHERE lower(email) = $1 OR lower(handle) IN ($2, $3) OR lower(username) IN ($2, $3) LIMIT 1',
      [email, handle.toLowerCase(), nick.toLowerCase()]
    );
    if (taken.rows.length) {
      const t = taken.rows[0];
      const what = t.email && t.email.toLowerCase() === email ? (fromTestWeb ? 'Ese correo ya está registrado.' : 'Ese Gmail ya está registrado.') :
        [t.handle, t.username].some((v) => v && v.toLowerCase() === handle.toLowerCase()) ? 'Ese User ya está en uso.' : 'Ese Apodo ya está en uso.';
      return res.status(409).json({ error: what + ' Elige otro.' });
    }
    if (!MAIL_CONFIGURED) return res.status(503).json({ error: 'El servicio de correo no está configurado. No se puede verificar la cuenta ahora.' });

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
      if (fromTestWeb) {
        return res.status(201).json({
          success: true,
          requiresVerification: true,
          message: 'Cuenta creada. No se pudo enviar el correo de verificación; inicia sesión más tarde para reenviarlo.'
        });
      }
      return res.status(503).json({ error: 'La cuenta se creó, pero no se pudo enviar el correo. Intenta iniciar sesión más tarde para reenviar la verificación.' });
    }

    res.status(201).json({
      success: true,
      requiresVerification: true,
      message: fromTestWeb ? 'Cuenta creada. Revisa tu correo y verifica tu cuenta antes de iniciar sesión.' : 'Cuenta creada. Revisa tu Gmail y verifica tu cuenta antes de iniciar sesión.'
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

    const restriction = restrictionLoginMessage(user);
    if (restriction) return res.status(403).json({ error: restriction, accountRestricted: true });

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

// Entrar como Desarrollador: solo web de pruebas, solo cuentas 11/12 y solo
// con DH_DEVELOPER_LOGIN_KEY configurada en el servidor. Sin esa variable de
// entorno (o si es corta) falla cerrado y no entra nadie.
app.post('/api/auth/developer-login', developerLoginRateLimit, async (req, res) => {
  if (!isTestWebOrigin(req)) {
    return res.status(403).json({ error: 'Este acceso solo está disponible en la web de pruebas.' });
  }
  const configuredKey = String(process.env.DH_DEVELOPER_LOGIN_KEY || '');
  if (configuredKey.length < 32) {
    return res.status(503).json({ error: 'El acceso de desarrollador no está configurado en el servidor.' });
  }
  const body = req.body || {};
  const ident = String(body.identifier || body.username || '').trim();
  const password = String(body.password || '');
  if (!ident || !password) return res.status(400).json({ error: 'Escribe tu usuario y la clave de desarrollador.' });
  if (!developerKeyMatches(password)) {
    return res.status(401).json({ error: 'Usuario o clave de desarrollador incorrectos.' });
  }
  if (!requireDB(res)) return;
  try {
    const user = await findAuthUser(pool, ident);
    if (!user || !DEVELOPER_ACCOUNT_IDS.has(Number(user.id))) {
      return res.status(401).json({ error: 'Usuario o clave de desarrollador incorrectos.' });
    }
    const restriction = restrictionLoginMessage(user);
    if (restriction) return res.status(403).json({ error: restriction, accountRestricted: true });
    if (!user.verified) {
      return res.status(403).json({ error: 'La cuenta de desarrollador aún no está verificada.' });
    }
    const token = jwt.sign(
      { id: user.id, email: user.email, username: user.username, handle: user.handle },
      JWT_SECRET,
      { expiresIn: '30d' }
    );
    return res.json({ success: true, token, user: { id: user.id, email: user.email, username: user.username, handle: user.handle, playerId: user.player_id || null } });
  } catch (err) {
    return res.status(500).json({ error: 'Error en el servidor al iniciar sesión.' });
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
      'SELECT id, email, username, handle, player_id, verified, banned, suspended_until FROM users WHERE id = $1 LIMIT 1',
      [userId]
    );
    const user = result.rows[0];
    if (!user || !user.verified) {
      return res.status(401).json({ success: false, error: 'La cuenta ya no está disponible o no está verificada.' });
    }
    const restriction = restrictionLoginMessage(user);
    if (restriction) {
      return res.status(403).json({ success: false, error: restriction, accountRestricted: true });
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
// Los registros históricos proceden de clientes y no tienen prueba de partida.
// Se conservan en la base de datos, pero no se publican como clasificación competitiva.
app.get('/api/leaderboard', async (_req, res) => {
  return res.json({
    leaderboard: [],
    verified: false,
    pendingServerValidation: true,
    message: 'El ranking competitivo estará disponible cuando las partidas puedan validarse en el servidor.'
  });
});

// Guardar puntaje en el ranking
// El cliente puede modificar sus propios valores y no constituye evidencia de una partida.
// Hasta disponer de un ledger validado por el servidor, no persistimos estadísticas enviadas por el navegador.
app.post('/api/leaderboard/submit', leaderboardRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  const validation = validateLeaderboardSubmission(req.body);
  if (!validation.ok) return res.status(400).json({ error: validation.error });

  return res.status(202).json({
    success: false,
    verified: false,
    pendingServerValidation: true,
    message: 'Las estadísticas se mantienen pendientes: el servidor todavía no puede verificar esta partida.'
  });
});

// Guardado y carga en la nube (cualquier cuenta con sesión válida)
app.post('/api/saves/cloud-save', saveRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const validation = validateCloudSave(req.body || {});
  if (!validation.ok) return res.status(400).json({ error: validation.error });
  const { slot } = validation;
  let serialized;
  let incomingUpdatedAt;
  try {
    const parsedSave = JSON.parse(validation.serialized);
    const normalizedTime = normalizeSaveTimestamp(parsedSave, Date.now());
    if (!normalizedTime.ok) return res.status(400).json({ error: normalizedTime.error });
    serialized = normalizedTime.serialized;
    incomingUpdatedAt = normalizedTime.updatedAt;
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
        cloud_saves.updated_at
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

// Perfil público de otro jugador: ID, fecha, estadísticas sincronizadas y
// descripción/banner. Nunca correo ni datos de partida crudos. Requiere sesión.
app.get('/api/users/profile', async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const nick = String(req.query.nick || '').trim().toLowerCase();
  if (!nick) return res.status(400).json({ error: 'Falta el nombre del jugador.' });
  try {
    const r = await pool.query(
      'SELECT id, username, player_id, created_at FROM users WHERE lower(username) = $1 AND verified = true LIMIT 1',
      [nick]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Jugador no encontrado.' });
    const u = r.rows[0];
    let stats = null;
    try {
      const led = await pool.query(
        "SELECT save_data FROM cloud_saves WHERE user_id = $1 AND save_slot = 'stats-ledger' LIMIT 1",
        [u.id]
      );
      if (led.rows.length && led.rows[0].save_data) stats = aggregateMatchLedger(led.rows[0].save_data);
    } catch (e) { stats = null; }
    if (!stats || !stats.matches) {
      // Respaldo: resumen público que el propio jugador sube al entrar/jugar.
      // Cubre cuentas anteriores al registro por partidas.
      try {
        const pub = await pool.query(
          "SELECT value FROM user_data WHERE user_id = $1 AND data_key = 'cloneXit.stats.v1' LIMIT 1",
          [u.id]
        );
        const v = pub.rows.length ? pub.rows[0].value : null;
        if (v && typeof v === 'object') {
          const num = (x) => Math.max(0, Math.min(100000000, Math.floor(Number(x) || 0)));
          const fallback = {
            kills: num(v.kills), matches: num(v.matches), deaths: num(v.deaths),
            bestStreak: num(v.bestStreak), victories: num(v.victories),
            days: num(v.days), timeSeconds: num(v.timeSeconds)
          };
          if (!stats || fallback.matches > (stats.matches || 0)) stats = fallback;
        }
      } catch (e) { /* sin resumen público */ }
    }
    let bio = '';
    let banner = 'default';
    try {
      const ex = await pool.query(
        "SELECT value FROM user_data WHERE user_id = $1 AND data_key = 'cloneXit.profileExtra.v1' LIMIT 1",
        [u.id]
      );
      const v = ex.rows.length ? ex.rows[0].value : null;
      if (v && typeof v === 'object') {
        if (typeof v.bio === 'string') bio = v.bio.slice(0, 140);
        if (typeof v.banner === 'string' && /^[a-z0-9_-]{1,40}$/i.test(v.banner)) banner = v.banner;
      }
    } catch (e) { /* sin perfil extra */ }
    res.json({
      profile: {
        nick: u.username,
        id: u.player_id || ('CX-' + u.id),
        createdAt: u.created_at,
        stats,
        bio,
        banner
      }
    });
  } catch (err) {
    console.error('Error en /api/users/profile:', err.message);
    res.status(500).json({ error: 'No se pudo cargar el perfil.' });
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

  try {
    const merged = await saveMatchLedger(pool, userId, req.body?.ledger);
    return res.json({ success: true, ledger: merged });
  } catch (err) {
    if (err instanceof TypeError) {
      return res.status(400).json({ error: err.message || 'El registro de partidas no es válido.' });
    }
    if (err instanceof RangeError) {
      return res.status(413).json({ error: err.message || 'El registro combinado supera el tamaño permitido.' });
    }
    console.error('Error en /api/saves/match-ledger:', err.message);
    return res.status(500).json({ error: 'No se pudieron fusionar las estadísticas.' });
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
  // Yuki-cuenta-test solo lleva insignia DESARROLLADOR, nunca verificado.
  const nicks = String(process.env.VERIFIED_NICKS || '').split(',').map((x) => x.trim().toLowerCase()).filter((x) => x && x !== 'yuki-test' && x !== 'yuki-cuenta-test');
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
    if (!isValidPlayerId(playerId)) {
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

    await saveIdentityClaims(client, playerId, fields);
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
const DAILY_COINS = 100;

// Catálogo público de tienda: el servidor conserva los precios y categorías autoritativos.
app.get('/api/shop/catalog', (req, res) => {
  res.set('Cache-Control', 'public, max-age=300');
  return res.json({ items: getPublicShopCatalog() });
});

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
  const price = getShopPrice(SHOP_PRICES, itemId);
  if (price === null) return res.status(400).json({ error: 'Ese artículo no está en la tienda.' });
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
    const currentCoins = account.rows[0].coins == null ? 350 : Number(account.rows[0].coins);
    if (safeCoinCredit(currentCoins, 0) === null) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'El saldo de la cuenta no es válido. Contacta con soporte.' });
    }
    if (currentCoins < price) {
      await client.query('ROLLBACK');
      return res.status(402).json({ error: 'No tienes suficientes monedas.' });
    }
    const debit = await client.query(
      'UPDATE users SET coins = COALESCE(coins, 350) - $2 WHERE id = $1 RETURNING coins',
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
      `UPDATE users SET coins = COALESCE(coins, 350) + $2, daily_claim = CURRENT_DATE
       WHERE id = $1
         AND (daily_claim IS NULL OR daily_claim < CURRENT_DATE)
         AND COALESCE(coins, 350) >= 0
         AND COALESCE(coins, 350) <= $3
       RETURNING coins`,
      [auth.id, DAILY_COINS, MAX_COIN_BALANCE - DAILY_COINS]
    );
    if (!r.rows.length) return res.status(409).json({ error: 'Ya reclamaste las monedas de hoy o alcanzaste el saldo máximo.' });
    if (safeCoinCredit(Number(r.rows[0].coins) - DAILY_COINS, DAILY_COINS) !== Number(r.rows[0].coins)) {
      return res.status(500).json({ error: 'El saldo resultante no es válido.' });
    }
    res.json({ success: true, coins: r.rows[0].coins, added: DAILY_COINS });
  } catch (err) {
    res.status(500).json({ error: 'No se pudo reclamar.' });
  }
});


// Recompensas (diaria 7 dias, ruleta, pase, codigos): el servidor decide monto y unicidad.
app.post('/api/rewards/claim', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res); if (!auth) return;
  if (!requireDB(res)) return;
  const type = String((req.body || {}).type || '');
  const today = new Date().toISOString().slice(0, 10);
  let key = '', amount = 0;
  if (type === 'daily7') { const day = Math.max(0, Math.min(6, Number(req.body.day) || 0)); key = 'daily7:' + today; amount = [50,80,100,120,150,200,300][day]; }
  else if (type === 'wheel') { key = 'wheel:' + today; amount = [20,50,80,100,150,200][Math.floor(Math.random() * 6)]; }
  else if (type === 'pass') { const lv = Math.max(1, Math.min(10, Number(req.body.level) || 0)); key = 'pass:' + lv; amount = lv * 50; }
  else if (type === 'code') { const codes = { DEADHORIZON: 200, YUMI: 150, ZOMBIE: 100 }; const code = String(req.body.code || '').trim().toUpperCase(); if (!codes[code]) return res.status(400).json({ error: 'Codigo no valido.' }); key = 'code:' + code; amount = codes[code]; }
  else return res.status(400).json({ error: 'Recompensa no valida.' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const ins = await client.query('INSERT INTO reward_claims (user_id, claim_key, amount) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING amount', [auth.id, key, amount]);
    if (!ins.rows.length) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Ya reclamado.' }); }
    const upd = await client.query('UPDATE users SET coins = COALESCE(coins,350) + $2 WHERE id=$1 RETURNING coins', [auth.id, amount]);
    await client.query('COMMIT');
    res.json({ success: true, added: amount, coins: upd.rows[0].coins });
  } catch (e) { await client.query('ROLLBACK'); res.status(500).json({ error: 'No se pudo reclamar.' }); }
  finally { client.release(); }
});


// Cofres: servidor decide precio y botin, descuenta una sola moneda.
app.post('/api/chests/open', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res); if (!auth) return;
  if (!requireDB(res)) return;
  const type = String((req.body || {}).type || '');
  const rnd = (a,b) => a + Math.floor(Math.random() * (b - a + 1));
  const defs = {
    common: { price: 120, items: () => [{id:'scrap',qty:rnd(30,59)},{id:'ammo_pistol',qty:rnd(12,27)},{id:'bandage',qty:1}] },
    military: { price: 280, items: () => [{id:'scrap',qty:rnd(70,119)},{id:'ammo_rifle',qty:rnd(30,59)},{id:'medkit',qty:1}] },
    legendary: { price: 500, items: () => [{id:'scrap',qty:rnd(150,249)},{id:'ammo_rifle',qty:rnd(60,99)},{id:'medkit',qty:2}] },
  };
  const def = defs[type]; if (!def) return res.status(400).json({ error: 'Cofre no valido.' });
  const debit = await pool.query('UPDATE users SET coins = COALESCE(coins,350) - $2 WHERE id=$1 AND COALESCE(coins,350) >= $2 RETURNING coins', [auth.id, def.price]);
  if (!debit.rows.length) return res.status(402).json({ error: 'Saldo insuficiente.' });
  res.json({ success: true, price: def.price, coins: debit.rows[0].coins, items: def.items() });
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
      `SELECT status, from_user_id, from_name, to_name FROM friend_requests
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
        return res.status(409).json({ error: duplicateFriendRequestMessage(row, auth.id) });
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

app.post('/api/clans', clanRateLimit, async (req, res) => {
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

app.post('/api/clans/join', clanRateLimit, async (req, res) => {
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

app.post('/api/clans/leave', clanRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const membership = await client.query('SELECT clan_id FROM clan_members WHERE user_id = $1 LIMIT 1', [auth.id]);
    if (!membership.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'No perteneces a ningún clan.' });
    }
    const clanId = Number(membership.rows[0].clan_id);
    // Serializa salidas y entradas del mismo clan antes de cambiar su liderazgo.
    await client.query('SELECT id FROM clans WHERE id = $1 FOR UPDATE', [clanId]);
    const r = await client.query('DELETE FROM clan_members WHERE user_id = $1 AND clan_id = $2 RETURNING clan_id', [auth.id, clanId]);
    if (!r.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'La membresía cambió. Actualiza el clan e inténtalo de nuevo.' });
    }
    // Si sale el líder, transfiere el liderazgo al miembro más antiguo que permanece.
    await transferClanLeadership(client, clanId, auth.id);
    // La limpieza ocurre dentro de la misma transacción que la salida.
    await client.query(
      'DELETE FROM clans c WHERE c.id = $1 AND NOT EXISTS (SELECT 1 FROM clan_members m WHERE m.clan_id = c.id)',
      [clanId]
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
    const r = await pool.query(
      `SELECT c.id, c.name, c.tag, c.level, c.max_members AS max, c.buff, c.description AS desc,
              (SELECT COUNT(*) FROM clan_members cm WHERE cm.clan_id = c.id)::int AS count
       FROM clan_members m JOIN clans c ON c.id = m.clan_id
       WHERE m.user_id = $1`,
      [auth.id]
    );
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
    const friends = await listFriendRelations(pool, auth.id);
    res.json({ friends });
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
  const validation = validateFriendResponse(req.body || {});
  if (!validation.ok) return res.status(400).json({ error: validation.error });
  const { from, accept } = validation;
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
    const added = Number(m.rows[0].gold);
    if (!Number.isSafeInteger(added) || added < 0 || added > MAX_COIN_BALANCE) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'La recompensa de ese correo no es válida.' });
    }
    const u = await client.query(
      'UPDATE users SET gold = COALESCE(gold, 0) + $1 WHERE id = $2 AND COALESCE(gold, 0) >= 0 AND COALESCE(gold, 0) <= $3 RETURNING gold',
      [added, auth.id, MAX_COIN_BALANCE - added]
    );
    if (!u.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'El saldo de Bolsa de Oro alcanzó su límite.' });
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
const USER_DATA_KEYS = new Set(['cloneXit.achv95.v1', 'cloneXit.friends.v1', 'cloneXit.skills.v1', 'cloneXit.profileExtra.v1', 'cloneXit.stash.v1', 'cloneXit.stats.v1']);

// Gasto de Bolsa de Oro: el servidor descuenta solo si el saldo alcanza.
app.post('/api/gold/spend', economyRateLimit, async (req, res) => {
  const auth = requireAuth(req, res);
  if (!auth) return;
  if (!requireDB(res)) return;
  const validation = validateCurrencySpend(req.body || {});
  if (!validation.ok) return res.status(400).json({ error: validation.error });
  try {
    const result = await pool.query(
      'UPDATE users SET gold = COALESCE(gold, 0) - $2 WHERE id = $1 AND COALESCE(gold, 0) >= $2 RETURNING gold',
      [auth.id, validation.amount]
    );
    if (!result.rows.length) {
      const account = await pool.query('SELECT gold FROM users WHERE id = $1', [auth.id]);
      if (!account.rows.length) return res.status(404).json({ error: 'Cuenta no encontrada.' });
      return res.status(402).json({ error: 'No tienes suficiente Bolsa de Oro.' });
    }
    return res.json({ success: true, gold: result.rows[0].gold, spent: validation.amount });
  } catch (err) {
    return res.status(500).json({ error: 'No se pudo completar el gasto.' });
  }
});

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



// ===== MONEDA UNICA + REGALOS =====
app.post('/api/coins/migrate', async (req, res) => {
  const auth = requireAuth(req, res); if (!auth) return;
  if (!requireDB(res)) return;
  const amount = Math.max(0, Math.min(200000, Math.floor(Number((req.body||{}).amount) || 0)));
  const key = 'coinsMigrated.v1';
  const done = await pool.query('SELECT value FROM user_data WHERE user_id=$1 AND data_key=$2', [auth.id, key]);
  if (done.rows[0]) {
    const u = await pool.query('SELECT coins FROM users WHERE id=$1', [auth.id]);
    return res.json({ success: true, already: true, coins: u.rows[0].coins ?? 350 });
  }
  const u = await pool.query('UPDATE users SET coins = COALESCE(coins,350) + $2 WHERE id=$1 RETURNING coins', [auth.id, amount]);
  await pool.query('INSERT INTO user_data (user_id, data_key, value) VALUES ($1,$2,$3) ON CONFLICT (user_id, data_key) DO UPDATE SET value=$3', [auth.id, key, JSON.stringify({ amount, at: Date.now() })]);
  res.json({ success: true, migrated: amount, coins: u.rows[0].coins });
});
app.post('/api/coins/gift', async (req, res) => {
  const auth = requireAuth(req, res); if (!auth) return;
  if (!requireDB(res)) return;
  const to = String((req.body||{}).to || '').trim();
  const amount = Math.floor(Number((req.body||{}).amount) || 0);
  if (!to || amount <= 0 || amount > 150) return res.status(400).json({ error: 'Solo puedes enviar de 1 a 150 monedas por regalo.' });
  const dest = await pool.query('SELECT id FROM users WHERE lower(username)=lower($1) OR lower(handle)=lower($1) LIMIT 1', [to]);
  if (!dest.rows[0] || dest.rows[0].id === auth.id) return res.status(404).json({ error: 'Ese jugador no existe o eres tú.' });
  const debit = await pool.query('UPDATE users SET coins = COALESCE(coins,350) - $2 WHERE id=$1 AND COALESCE(coins,350) >= $2 RETURNING coins', [auth.id, amount]);
  if (!debit.rows[0]) return res.status(400).json({ error: 'No tienes monedas suficientes.' });
  await pool.query('UPDATE users SET coins = COALESCE(coins,350) + $2 WHERE id=$1', [dest.rows[0].id, amount]);
  await pool.query('INSERT INTO mails (user_id, subject, gold) VALUES ($1,$2,0)', [dest.rows[0].id, '🪙 Un amigo te envió ' + amount + ' monedas']);
  res.json({ success: true, coins: debit.rows[0].coins, sent: amount });
});

// ===== ADMIN =====
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || 'kimkimgod44@gmail.com').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
async function requireAdmin(req, res) {
  if (req.headers['x-admin-key'] && req.headers['x-admin-key'] === (process.env.ADMIN_PASSWORD || 'DH')) {
    if (!requireDB(res)) return null;
    return { id: 0, email: 'admin', username: 'Admin' };
  }
  const auth = requireAuth(req, res);
  if (!auth) return null;
  if (!requireDB(res)) return null;
  const r = await pool.query('SELECT id, email, username FROM users WHERE id = $1 LIMIT 1', [auth.id]);
  const u = r.rows[0];
  if (!u || !ADMIN_EMAILS.includes(String(u.email || '').toLowerCase())) {
    res.status(403).json({ error: 'Solo la administradora puede entrar aquí.' });
    return null;
  }
  return u;
}
app.get('/api/admin/users', async (req, res) => {
  if (!await requireAdmin(req, res)) return;
  const q = String(req.query.q || '').trim();
  const r = q
    ? await pool.query("SELECT id, email, username, handle, player_id, verified, banned, coins, gold, banner_id FROM users WHERE username ILIKE $1 OR email ILIKE $1 OR handle ILIKE $1 ORDER BY id DESC LIMIT 50", ['%' + q + '%'])
    : await pool.query('SELECT id, email, username, handle, player_id, verified, banned, coins, gold, banner_id FROM users ORDER BY id DESC LIMIT 50');
  res.json({ users: r.rows });
});
app.get('/api/admin/user/:id', async (req, res) => {
  if (!await requireAdmin(req, res)) return;
  const id = Number(req.params.id);
  const u = await pool.query('SELECT id, email, username, handle, player_id, verified, banned, coins, gold, banner_id FROM users WHERE id = $1', [id]);
  if (!u.rows[0]) return res.status(404).json({ error: 'Cuenta no encontrada.' });
  const owned = await pool.query('SELECT item_id, bought_at FROM shop_owned WHERE user_id = $1 ORDER BY bought_at DESC', [id]);
  const mails = await pool.query('SELECT id, subject, gold, claimed, created_at FROM mails WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20', [id]);
  res.json({ user: u.rows[0], owned: owned.rows, mails: mails.rows });
});
app.post('/api/admin/user/:id/action', async (req, res) => {
  if (!await requireAdmin(req, res)) return;
  const id = Number(req.params.id);
  const { action, amount, subject, reason } = req.body || {};
  const target = (await pool.query('SELECT id, email, username FROM users WHERE id = $1 LIMIT 1', [id])).rows[0];
  if (!target) return res.status(404).json({ error: 'Cuenta no encontrada.' });
  let suspendedUntil = null;
  if (action === 'ban') await pool.query('UPDATE users SET banned = true WHERE id = $1', [id]);
  else if (action === 'unban') await pool.query('UPDATE users SET banned = false WHERE id = $1', [id]);
  else if (action === 'verify') await pool.query('UPDATE users SET verified = true WHERE id = $1', [id]);
  else if (action === 'gift-coins') await pool.query('UPDATE users SET coins = COALESCE(coins,350) + $2 WHERE id = $1', [id, Math.max(0, Math.min(100000, Number(amount) || 0))]);
  else if (action === 'gift-gold') await pool.query('UPDATE users SET gold = COALESCE(gold,0) + $2 WHERE id = $1', [id, Math.max(0, Math.min(100000, Number(amount) || 0))]);
  else if (action === 'suspend') {
    const days = Math.max(1, Math.min(365, Number(amount) || 7));
    const r = await pool.query("UPDATE users SET suspended_until = CURRENT_TIMESTAMP + ($2 || ' days')::interval WHERE id = $1 RETURNING suspended_until", [id, String(days)]);
    suspendedUntil = r.rows[0]?.suspended_until || null;
  }
  else if (action === 'unsuspend') await pool.query('UPDATE users SET suspended_until = NULL WHERE id = $1', [id]);
  else if (action === 'mail') await pool.query('INSERT INTO mails (user_id, subject, gold) VALUES ($1,$2,$3)', [id, String(subject || 'Regalo de Dead Horizon').slice(0, 120), Math.max(0, Math.min(100000, Number(amount) || 0))]);
  else return res.status(400).json({ error: 'Acción no válida.' });

  let emailSent = false;
  let emailWarning = null;
  if ((action === 'ban' || action === 'suspend') && target.email) {
    if (!MAIL_CONFIGURED) {
      emailWarning = 'La sanción se aplicó, pero el correo no está configurado.';
    } else {
      try {
        const mail = accountRestrictionEmail({
          username: target.username,
          kind: action,
          reason,
          until: suspendedUntil,
          supportEmail: SUPPORT_EMAIL
        });
        await sendMail({ to: target.email, ...mail });
        emailSent = true;
      } catch (mailError) {
        console.error('No se pudo enviar el aviso de sanción:', mailError.message);
        emailWarning = 'La sanción se aplicó, pero no se pudo enviar el correo de aviso.';
      }
    }
  }
  res.json({ success: true, action, emailSent, ...(emailWarning ? { emailWarning } : {}) });
});
app.post('/api/admin/gift-all', async (req, res) => {
  if (!await requireAdmin(req, res)) return;
  const coins = Math.max(0, Math.min(100000, Number((req.body || {}).coins) || 0));
  const gold = Math.max(0, Math.min(100000, Number((req.body || {}).gold) || 0));
  if (!coins && !gold) return res.status(400).json({ error: 'Pon monedas u oro.' });
  const r = await pool.query('UPDATE users SET coins = COALESCE(coins,350) + $1, gold = COALESCE(gold,0) + $2 WHERE verified = true RETURNING id', [coins, gold]);
  await pool.query("INSERT INTO mails (user_id, subject, gold) SELECT id, $1, 0 FROM users WHERE verified = true", ['Premio para todos: +' + coins + ' monedas' + (gold ? ' y +' + gold + ' oro' : '')]);
  res.json({ success: true, users: r.rows.length, coins, gold });
});
app.post('/api/stats/sync', async (req, res) => {
  const auth = requireAuth(req, res); if (!auth) return; if (!requireDB(res)) return;
  const b = req.body || {};
  const xp = Math.max(0, Math.min(1000000, Number(b.xp) || 0));
  const kills = Math.max(0, Math.min(1000000, Number(b.kills) || 0));
  const matches = Math.max(0, Math.min(100000, Number(b.matches) || 0));
  const victories = Math.max(0, Math.min(100000, Number(b.victories) || 0));
  const r = await pool.query('UPDATE users SET xp=GREATEST(COALESCE(xp,0),$2), kills=GREATEST(COALESCE(kills,0),$3), matches=GREATEST(COALESCE(matches,0),$4), victories=GREATEST(COALESCE(victories,0),$5) WHERE id=$1 RETURNING xp,kills,matches,victories', [auth.id, xp, kills, matches, victories]);
  res.json({ success: true, stats: r.rows[0] });
});
app.get('/api/inventory', async (req, res) => {
  const auth = requireAuth(req, res); if (!auth) return; if (!requireDB(res)) return;
  const owned = await pool.query('SELECT item_id, bought_at FROM shop_owned WHERE user_id=$1 ORDER BY bought_at DESC', [auth.id]);
  const u = await pool.query('SELECT coins, gold, badge, verified FROM users WHERE id=$1', [auth.id]);
  res.json({ success: true, owned: owned.rows, coins: u.rows[0]?.coins, gold: u.rows[0]?.gold, badge: [11, 12, 13].includes(auth.id) ? 'developer' : u.rows[0]?.badge, verified: [11, 12, 13].includes(auth.id) ? false : u.rows[0]?.verified });
});
app.post('/api/profile/badge', async (req, res) => {
  const auth = requireAuth(req, res); if (!auth) return; if (!requireDB(res)) return;
  const badge = String((req.body || {}).badge || 'verified').slice(0, 30);
  // Las cuentas desarrolladoras (id 11 y 12) solo pueden usar DESARROLLADOR o ninguna.
  const allowed = [11, 12, 13].includes(auth.id) ? ['developer', 'none'] : ['verified', 'none'];
  if (!allowed.includes(badge)) return res.status(403).json({ error: 'Esa insignia no está disponible para tu cuenta.' });
  await pool.query('UPDATE users SET badge=$2 WHERE id=$1', [auth.id, badge]);
  res.json({ success: true, badge });
});
app.get('/api/events', async (req, res) => {
  if (!requireDB(res)) return;
  const r = await pool.query('SELECT id, title, description, gold, starts_at, ends_at FROM events WHERE starts_at <= CURRENT_TIMESTAMP AND (ends_at IS NULL OR ends_at >= CURRENT_TIMESTAMP) ORDER BY starts_at DESC LIMIT 20');
  res.json({ events: r.rows });
});
app.post('/api/admin/events', async (req, res) => {
  if (!await requireAdmin(req, res)) return;
  const { title, description, gold, days } = req.body || {};
  if (!title) return res.status(400).json({ error: 'Ponle título al evento.' });
  const r = await pool.query('INSERT INTO events (title, description, gold, ends_at) VALUES ($1,$2,$3, CURRENT_TIMESTAMP + ($4 || \' days\')::interval) RETURNING id, title',
    [String(title).slice(0, 120), String(description || '').slice(0, 300), Math.max(0, Number(gold) || 0), String(Math.max(1, Math.min(60, Number(days) || 7)))]);
  res.json({ success: true, event: r.rows[0] });
});

app.get('/api/health', (req, res) => {
  const ready = dbReady && !!process.env.DATABASE_URL;
  res.status(ready ? 200 : 503).json({
    status: ready ? 'online' : 'degraded',
    database: ready ? 'ready' : 'unavailable',
    reason: ready ? null : (dbInitError || 'db_not_configured'),
    game: 'Dead Horizon Multiplayer Server',
    players: typeof wss !== 'undefined' ? activePlayers(wss) : 0,
    maxPlayers: MAX_PLAYERS,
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
const socketRateLimiter = createSocketRateLimiter();
const MAX_SPECTATORS = 10;
const MAX_ROOM = 8;
const RECONNECT_GRACE_MS = 45_000;
const globalHistory = []; // últimos 50 mensajes del chat global
const pendingDuoInvites = new Map(); // invitaciones verificadas por cuenta, sala y TTL
const { addPendingDuoInvite, consumePendingDuoInvite } = require('./server-duo-invites.cjs');
const { sanitizePublicAchievements } = require('./server-achievements.cjs');
const { sanitizeTeamSignal } = require('./server-team-signal.cjs');
const { isValidPlayerId, createNextPlayerId } = require('./server-player-id.cjs');

function roomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let c;
  do {
    c = 'CX-' + Array.from(crypto.randomBytes(4), (x) => chars[x % chars.length]).join('');
  } while (rooms.has(c));
  return c;
}

function sendTo(ws, data) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
}

// Presencia real: que amigos de este jugador estan conectados ahora mismo
function friendsPresence(me) {
  const online = [];
  if (!me || !me.friends) return online;
  for (const c of clients.values()) {
    if (!c || !c.authenticated || c === me) continue;
    const name = String(c.username || '').toLowerCase();
    if (name && me.friends.has(name)) online.push({ nick: c.username, inRoom: !!c.room });
  }
  return online;
}
function notifyFriendsPresence(username, online, inRoom) {
  const key = String(username || '').toLowerCase();
  if (!key) return;
  for (const [w, c] of clients) {
    if (c && c.friends && c.friends.has(key)) {
      sendTo(w, { type: 'presence_update', nick: username, online: !!online, inRoom: !!inRoom });
    }
  }
}

function allowSocketAction(client, category, max, windowMs) {
  const identity = client && client.authenticated && Number.isSafeInteger(Number(client.accountId)) && Number(client.accountId) > 0
    ? 'account:' + Number(client.accountId)
    : 'guest:' + String(client?.id || 'unknown');
  return socketRateLimiter.allow(identity + ':' + category, max, windowMs);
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
    mode: room.mode || 'cooperativo',
    difficulty: room.difficulty || 'normal',
    map: room.map || 'original',
    started: !!room.started,
    maxPlayers: MAX_ROOM,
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
    // La sala vacía vive 15 minutos más antes de eliminarse por completo (Yumi, 2026-12-29)
    room.emptySince = Date.now();
    room.expiresAt = room.emptySince + 15 * 60 * 1000;
    room.lastHostName = me.username;
    room.started = false;
    if (room._expireTimer) clearTimeout(room._expireTimer);
    room._expireTimer = setTimeout(() => {
      if (room.members.size === 0 && rooms.get(room.code) === room) {
        for (const w of Array.from(room.spectators)) {
          const c = clients.get(w);
          if (c) c.spectating = null;
          sendTo(w, { type: 'spectate_ended', reason: 'room_closed' });
        }
        room.spectators.clear();
        rooms.delete(room.code);
      }
    }, 15 * 60 * 1000);
    if (room._expireTimer.unref) room._expireTimer.unref();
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
    sendTo(ws, { type: 'room_joined', code: room.code, host: hostMe ? hostMe.username : me.username, hostId: room.host, players: players.map((p) => p.username), selfId: me.id, mode: room.mode || 'cooperativo', difficulty: room.difficulty || 'normal', map: room.map || 'original', started: !!room.started, maxPlayers: MAX_ROOM, state: snapshot });
    sendTo(ws, { type: 'init', selfId: me.id, players: players.filter((p) => p.id !== me.id), room: snapshot });
    return true;
  }
  leaveRoom(ws);
  // Si la salida anterior cerró esta misma sala, nunca insertar en una referencia huérfana.
  if (rooms.get(room.code) !== room) return false;
  room.members.add(ws);
  room.emptySince = null; room.expiresAt = null;
  if (room._expireTimer) { clearTimeout(room._expireTimer); room._expireTimer = null; }
  if (!roomMembers(room).some((p) => p.id === room.host)) room.host = me.id;
  me.room = room.code;
  me.roomJoinedAt = Date.now();
  me.disconnectedAt = null;
  if (!Number.isSafeInteger(room.revision)) room.revision = 0;
  room.revision += 1;
  const players = roomPlayers(room);
  const hostMe = roomMembers(room).find((p) => p.id === room.host);
  const snapshot = buildRoomSnapshot(room, clients);
  sendTo(ws, { type: 'room_joined', code: room.code, host: hostMe ? hostMe.username : me.username, hostId: room.host, players: players.map((p) => p.username), selfId: me.id, mode: room.mode || 'cooperativo', difficulty: room.difficulty || 'normal', map: room.map || 'original', started: !!room.started, maxPlayers: MAX_ROOM, state: snapshot });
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
  // Límite global: máximo 100 jugadores conectados a la vez.
  if (!fitsWithinLimit(wss)) {
    try { ws.send(JSON.stringify({ type: 'server_full', error: 'Servidor lleno: ya hay 100 jugadores conectados. Intenta en unos minutos.', players: MAX_PLAYERS, maxPlayers: MAX_PLAYERS })); } catch (e) { /* socket cerrado */ }
    ws.close(4429, 'Server full: 100 players');
    return;
  }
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
    if (msg.type === 'ping') {
      const t = Number(msg.t);
      const now = Date.now();
      if (me.lastPingAt && now - me.lastPingAt < 5000) return;
      me.lastPingAt = now;
      if (Number.isSafeInteger(t) && t > 0) sendTo(ws, { type: 'pong', t });
      return;
    }

    if (msg.type === 'join') {
      // Una conexión solo puede fijar su identidad una vez.
      if (me.joined) return;
      let suppliedToken;
      try {
        suppliedToken = requireSocketToken(msg.token);
      } catch (_) {
        sendTo(ws, { type: 'auth_error', error: 'Debes iniciar sesión con una cuenta para jugar.' });
        ws.close(4401, 'Authentication required');
        return;
      }
      try {
        if (!dbReady) throw new Error('Database unavailable');
        const identity = await resolveSocketIdentity(suppliedToken, {
            verify: (token) => jwt.verify(token, JWT_SECRET),
            findUser: async (accountId) => {
              const result = await pool.query(
                'SELECT id, username, verified FROM users WHERE id = $1 LIMIT 1',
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
      me.joined = true;
      me.avatar = String(msg.avatar || me.avatar || '').slice(0, 16);
      const resumed = me.authenticated
        ? rebindDisconnectedSession({ socket: ws, client: me, clients, rooms, now: Date.now() })
        : null;
      sendTo(ws, { type: 'global_history', messages: globalHistory });
      if (me.authenticated) notifyFriendsPresence(me.username, true, !!me.room);
      if (resumed) {
        const closedRooms = new Set(resumed.closedRooms || []);
        for (const changedRoom of resumed.changedRooms || []) {
          if (closedRooms.has(changedRoom)) {
            for (const spectatorSocket of Array.from(changedRoom.spectators || [])) {
              const spectator = clients.get(spectatorSocket);
              if (spectator) spectator.spectating = null;
              sendTo(spectatorSocket, { type: 'spectate_ended', reason: 'room_closed' });
            }
            changedRoom.spectators?.clear();
            changedRoom.watchers?.clear();
          } else if (changedRoom !== resumed.room && rooms.get(changedRoom.code) === changedRoom) {
            updateZombieStream(changedRoom);
            broadcastRoomUpdate(changedRoom);
          }
        }
      }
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
      if (!allowSocketAction(me, 'global-chat', 8, 10_000)) return sendTo(ws, { type: 'chat_error', error: 'Estás enviando mensajes demasiado rápido.' });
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
      if (!allowSocketAction(me, 'direct-message', 8, 60_000)) return sendTo(ws, { type: 'dm_error', error: 'Espera un momento antes de enviar más mensajes.' });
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
      if (!allowSocketAction(me, 'direct-message-history', 20, 60_000)) return sendTo(ws, { type: 'dm_error', error: 'Espera un momento antes de consultar más conversaciones.' });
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
      if (!allowSocketAction(me, 'room-list', 12, 60_000)) return sendTo(ws, { type: 'room_error', error: 'Estás actualizando la lista demasiado rápido.' });
      const list = Array.from(rooms.values())
        .filter((r) => r.members.size > 0 || (r.expiresAt && r.expiresAt > Date.now()))
        .map((r) => {
          const members = roomMembers(r);
          const host = members.find((p) => p.id === r.host);
          return {
            code: r.code,
            count: r.members.size,
            names: members.map((p) => p.username).slice(0, MAX_ROOM),
            host: host ? host.username : (r.lastHostName || '—'),
            expiresAt: r.members.size === 0 ? r.expiresAt : null,
            mode: r.mode || 'cooperativo',
            difficulty: r.difficulty || 'normal',
            map: r.map || 'original',
            started: !!r.started,
            maxPlayers: MAX_ROOM
          };
        });
      sendTo(ws, { type: 'room_list', rooms: list });
      return;
    }

    if (msg.type === 'room_create') {
      if (!allowSocketAction(me, 'room-create', 3, 60_000)) return sendTo(ws, { type: 'room_error', error: 'Has creado demasiadas salas. Espera un minuto.' });
      const options = normalizeRoomOptions({ map: msg.map, difficulty: msg.difficulty });
      const room = { code: roomCode(), host: me.id, ...options, members: new Set(), spectators: new Set(), watchers: new Set(), started: false, revision: 1, zombies: [], zombieSeq: 0, zombieUpdatedAt: 0, createdAt: Date.now() };
      rooms.set(room.code, room);
      joinRoom(ws, room);
      return;
    }

    if (msg.type === 'room_join') {
      if (!allowSocketAction(me, 'room-join', 12, 60_000)) return sendTo(ws, { type: 'room_error', error: 'Estás intentando entrar a demasiadas salas. Espera un momento.' });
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
      sendTo(ws, { type: 'friends_presence', online: friendsPresence(me) });
      return;
    }

    if (msg.type === 'room_invite') {
      if (!allowSocketAction(me, 'room-invite', 10, 60_000)) return sendTo(ws, { type: 'invite_error', error: 'Espera un momento antes de invitar de nuevo.' });
      const code = String(msg.code || '').trim().toUpperCase();
      const wanted = String(msg.target || '').trim().toLowerCase();
      if (!me.authenticated || !code || !wanted || me.room !== code) {
        return sendTo(ws, { type: 'invite_error', error: 'Primero crea o entra a una sala.' });
      }
      let sent = false;
      for (const [w, c] of clients) {
        if (w !== ws && c.authenticated && String(c.username || '').toLowerCase() === wanted) {
          sendTo(w, { type: 'room_invite', from: me.username, code });
          sent = true;
        }
      }
      return sendTo(ws, sent
        ? { type: 'invite_sent', target: msg.target }
        : { type: 'invite_error', error: 'Ese amigo no está conectado ahora.' });
    }

    if (msg.type === 'spectate_friend') {
      if (!allowSocketAction(me, 'spectate-friend', 6, 60_000)) return sendTo(ws, { type: 'spectate_error', error: 'Espera un momento antes de volver a solicitar acceso.' });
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

    if (msg.type === 'clan_chat') {
      if (!allowSocketAction(me, 'clan-chat', 8, 10_000)) return sendTo(ws, { type: 'clan_chat_error', error: 'Estás enviando mensajes demasiado rápido.' });
      // Solo cuentas autenticadas y miembros verificados por ID reciben el chat del clan.
      if (!me.authenticated || !dbReady || !Number.isSafeInteger(Number(me.accountId)) || Number(me.accountId) <= 0) {
        return sendTo(ws, { type: 'clan_chat_error', error: 'Inicia sesión con una cuenta que pertenezca a un clan.' });
      }
      try {
        const { listClanMemberAccountIds } = require('./server-clan-war.cjs');
        const allowedIds = await listClanMemberAccountIds(pool, me.accountId);
        if (!allowedIds.has(Number(me.accountId))) {
          return sendTo(ws, { type: 'clan_chat_error', error: 'No perteneces a un clan sincronizado.' });
        }
        const text = String(msg.text || '').trim().slice(0, 240);
        if (!text) return;
        const out = JSON.stringify({ type: 'clan_chat', text, from: me.username, user: me.username });
        for (const [w, c] of clients) {
          if (w !== ws && w.readyState === WebSocket.OPEN && c && c.authenticated === true &&
              allowedIds.has(Number(c.accountId))) w.send(out);
        }
        sendTo(ws, { type: 'clan_chat_sent', from: me.username, text, sentAt: Date.now() });
      } catch (err) {
        sendTo(ws, { type: 'clan_chat_error', error: 'No se pudo verificar la membresía del clan.' });
      }
      return;
    }
    if (msg.type === 'clan_war_start') {
      if (!allowSocketAction(me, 'clan-war-start', 2, 60_000)) return sendTo(ws, { type: 'clan_war_error', error: 'Espera antes de volver a enviar el aviso.' });
      if (!me.authenticated || !dbReady || !Number.isSafeInteger(Number(me.accountId)) || Number(me.accountId) <= 0) {
        return sendTo(ws, { type: 'clan_war_error', error: 'Inicia sesión con una cuenta que pertenezca a un clan.' });
      }
      try {
        const { listClanMemberAccountIds, isClanWarRecipient } = require('./server-clan-war.cjs');
        const allowedIds = await listClanMemberAccountIds(pool, me.accountId);
        if (!allowedIds.has(Number(me.accountId))) {
          return sendTo(ws, { type: 'clan_war_error', error: 'No perteneces a un clan sincronizado.' });
        }
        const out = JSON.stringify({
          type: 'clan_war_start',
          rival: String(msg.rival || '').trim().slice(0, 80),
          user: me.username
        });
        for (const [w, client] of clients) {
          if (w.readyState === WebSocket.OPEN && isClanWarRecipient(client, allowedIds, ws, w)) w.send(out);
        }
      } catch (err) {
        sendTo(ws, { type: 'clan_war_error', error: 'No se pudo verificar la membresía del clan.' });
      }
      return;
    }
    const room = me.room ? rooms.get(me.room) : null;
    if (!room || !room.members.has(ws)) return; // solo miembros actuales pueden sincronizar la sala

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
      if (!room.watchers.size) return;
      if (!allowSocketAction(me, 'spectator-zombie-stream', 6, 1_000)) return;
      const zombies = sanitizeZombieSnapshot(msg.z);
      if (!zombies) return;
      const payload = JSON.stringify({ type: 'spec_zombies', id: me.id, z: zombies });
      for (const w of room.watchers) if (w !== ws && w.readyState === WebSocket.OPEN) w.send(payload);
      return;
    }

    // Iniciar partida: avisa a todos los de la sala (aunque sea un solo jugador)
    if (msg.type === 'room_start') {
      if (room.host !== me.id || me.disconnectedAt || !room.members.has(ws)) {
        return sendTo(ws, { type: 'room_error', error: 'Solo el anfitrión actual puede iniciar la partida.' });
      }
      room.started = true;
      room.revision = (Number(room.revision) || 0) + 1;
      const state = buildRoomSnapshot(room, clients);
      broadcastRoom(room, { type: 'room_started', code: room.code, by: me.username, members: roomMembers(room).map((p) => p.username), mode: room.mode || 'cooperativo', difficulty: room.difficulty || 'normal', map: room.map || 'original', started: true, maxPlayers: MAX_ROOM, state });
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
    // Resumen cosmético de logros: sanitizado y vinculado al usuario autenticado.
    if (msg.type === 'achievements') {
      const vr = me.room ? rooms.get(me.room) : null;
      if (!vr || !vr.members.has(ws)) return;
      if (!allowSocketAction(me, 'achievement-summary', 4, 60_000)) {
        return sendTo(ws, { type: 'achievement_error', error: 'Espera antes de volver a sincronizar tus logros.' });
      }
      const payload = sanitizePublicAchievements(msg.payload, me.username, Date.now());
      if (!payload) return;
      broadcastRoom(vr, { type: 'achievements', from: me.username, payload }, ws);
      return;
    }

    // Invitaciones de dúo: el servidor valida amistad y presencia en la misma sala.
    if (msg.type === 'duo_invite') {
      if (!allowSocketAction(me, 'duo-invite', 8, 60_000)) return sendTo(ws, { type: 'duo_invite_error', error: 'Has enviado demasiadas invitaciones. Espera un momento.' });
      const room = me.room ? rooms.get(me.room) : null;
      if (!me.authenticated || !room || !room.members.has(ws) || !dbReady ||
          !Number.isSafeInteger(Number(me.accountId)) || Number(me.accountId) <= 0) {
        sendTo(ws, { type: 'duo_invite_error', error: 'Debes entrar a una sala con una cuenta válida para invitar.' });
        return;
      }
      const recipient = findUniqueSocketRecipient(
        Array.from(room.members, (memberWs) => [memberWs, clients.get(memberWs)]),
        { sender: ws, targetUsername: String(msg.to || ''), openState: WebSocket.OPEN }
      );
      if (!recipient) {
        sendTo(ws, { type: 'duo_invite_error', error: 'Ese amigo no está conectado de forma única en esta sala.' });
        return;
      }
      const [targetWs, target] = recipient;
      if (!target.authenticated || !Number.isSafeInteger(Number(target.accountId)) || Number(target.accountId) <= 0) {
        sendTo(ws, { type: 'duo_invite_error', error: 'El amigo debe entrar con su cuenta.' });
        return;
      }

      const now = Date.now();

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
          sendTo(ws, { type: 'duo_invite_error', error: 'Solo puedes formar dúo con amigos que hayan aceptado tu solicitud.' });
          return;
        }
        if (clients.get(ws) !== me || clients.get(targetWs) !== target ||
            ws.readyState !== WebSocket.OPEN || targetWs.readyState !== WebSocket.OPEN ||
            me.room !== target.room || !room.members.has(ws) || !room.members.has(targetWs)) return;

        if (msg.accepted === true) {
          const consumed = consumePendingDuoInvite(pendingDuoInvites, {
            roomCode: room.code,
            fromId: Number(target.accountId),
            toId: Number(me.accountId),
            now
          });
          if (!consumed) return sendTo(ws, { type: 'duo_invite_error', error: 'La invitación ya venció o no existe.' });
          sendTo(targetWs, {
            type: 'duo_invite', from: me.username, to: target.username, accepted: true
          });
          sendTo(ws, {
            type: 'duo_invite_accepted', from: target.username, to: me.username, accepted: true
          });
          return;
        }

        const stored = addPendingDuoInvite(pendingDuoInvites, {
          roomCode: room.code,
          fromId: Number(me.accountId),
          toId: Number(target.accountId),
          now
        });
        if (!stored) return sendTo(ws, { type: 'duo_invite_error', error: 'No se pudo registrar la invitación.' });
        sendTo(targetWs, {
          type: 'duo_invite',
          from: me.username,
          to: target.username,
          accepted: false
        });
        sendTo(ws, { type: 'duo_invite_sent', to: target.username });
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
      if (!allowSocketAction(me, 'team-gift', 4, 60_000)) return sendTo(ws, { type: 'team_gift_error', error: 'Has enviado demasiados suministros. Espera un momento.' });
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

    // Avisos visuales y tácticos: solo se retransmiten campos permitidos y la identidad autenticada.
    if (['beacon_flare','radar_ping','tactical_ping','team_emote','vehicle_horn','zombie_eliminated'].includes(msg.type)) {
      if (!allowSocketAction(me, 'team-signal', 12, 5_000)) return;
      const signal = sanitizeTeamSignal(msg.type, msg, me.username);
      if (!signal) return;
      broadcastRoom(room, { ...signal, id: me.id, username: me.username }, ws);
      return;
    }

    // Estado de horda del anfitrión (v62): solo campos validados al resto de la sala.
    if (msg.type === 'horde_state') {
      if (room.host !== me.id) return;
      if (!allowSocketAction(me, 'horde-state', 12, 5_000)) return;
      const wave = Number(msg.wave);
      if (!Number.isInteger(wave) || wave < 0 || wave > 10000) return;
      broadcastRoom(room, { type: 'horde_state', wave, active: msg.active === true }, ws);
      return;
    }

    // Disparos de los invitados (v62): el anfitrión aplica el daño.
    if (msg.type === 'zombie_hit') {
      if (!allowSocketAction(me, 'zombie-hit', 60, 1_000)) return;
      if (typeof msg.id !== 'string' || !msg.id || msg.id.length > 80) return;
      const amount = Number(msg.amount);
      if (!Number.isFinite(amount) || amount <= 0 || amount > 4000) return;
      const hostWs = roomMembers(room).find((w) => clients.get(w)?.id === room.host);
      if (!hostWs || hostWs === ws) return;
      sendTo(hostWs, { type: 'zombie_hit', id: msg.id, amount, head: !!msg.head, from: me.username });
      return;
    }

    // Revivir compañeros caídos
    if (msg.type === 'set_profile') {
      me.avatar = String(msg.avatar || '').slice(0, 16);
      return;
    }
    if (msg.type === 'revive_downed') {
      if (!allowSocketAction(me, 'revive-downed', 4, 60_000)) return;
      if (!markPlayerDowned(me, msg)) return;
      broadcastRoom(room, { type: 'revive_downed', id: me.id, username: me.username, x: me.downedX, z: me.downedZ }, ws);
      return;
    }
    // El cliente no puede declararse reanimado por sí mismo.
    // revive_up solo se emite desde el servidor después de validar revive_do.
    if (msg.type === 'revive_do') {
      if (!allowSocketAction(me, 'revive-do', 4, 60_000)) return;
      const wanted = String(msg.target || '').trim().slice(0, 40).toLowerCase();
      if (!wanted) return;
      const matches = roomMembers(room).filter((p) => String(p.username || '').toLowerCase() === wanted);
      if (matches.length !== 1) return;
      const target = matches[0];
      if (!canRevivePlayer(me, target, Date.now(), 3.4)) {
        return sendTo(ws, { type: 'revive_error', error: 'Acércate a un compañero caído para poder revivirlo.' });
      }
      clearPlayerDowned(target);
      for (const memberSocket of room.members) {
        if (clients.get(memberSocket) === target) sendTo(memberSocket, { type: 'revive_do', by: me.username });
      }
      broadcastRoom(room, { type: 'revive_up', id: target.id, username: target.username }, ws);
      return;
    }

    if (msg.type === 'chat') {
      if (!allowSocketAction(me, 'room-chat', 10, 10_000)) return;
      const text = typeof msg.text === 'string'
        ? msg.text.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 120)
        : '';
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
    if (disconnected && disconnected.authenticated) notifyFriendsPresence(disconnected.username, false, false);
    leaveRoom(ws);
    clients.delete(ws);
  });
});

server.listen(port, () => {
  console.log(`Servidor Multijugador y API Dead Horizon activo en puerto ${port}`);
});
