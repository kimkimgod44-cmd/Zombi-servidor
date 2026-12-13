'use strict';
// Advertencias (cuentas con estadísticas sospechosas) y edición de estadísticas. Solo dueño.
// /api/rewards/warnings        -> lista de cuentas con sus estadísticas y señales de alerta
// /api/rewards/stats/edit      -> cambia estadísticas de una cuenta (queda registrado)
// /api/rewards/stats/edits     -> últimos cambios hechos con el panel

const DAY = 864e5, HOUR = 36e5;
const RANKS = [[100000, 'Top global'], [40000, 'Gran maestro'], [20000, 'Heroico élite'], [10000, 'Heroico'], [5500, 'Diamante'], [2500, 'Platino'], [1000, 'Oro'], [500, 'Plata'], [150, 'Bronce']];
const EDIT_FIELDS = ['kills', 'bw', 'hs', 'shots', 'hits', 'deaths', 'matches', 'games', 'boss', 'play', 'pts', 'rounds', 'best'];
// Umbrales de las alertas (ajustables)
const RULES = { topDays: 14, fastKills: 500, fastDays: 3, maxKph: 2000, minPlayH: 0.05, maxAcc: 0.85, minHits: 200 };
let OWNERS = [];

async function init(pool, owners) {
  OWNERS = owners || [];
  await pool.query(`CREATE TABLE IF NOT EXISTS stat_edits (
    id SERIAL PRIMARY KEY, by_name TEXT NOT NULL, target TEXT NOT NULL, changes TEXT NOT NULL, created BIGINT NOT NULL)`);
}

function rankOf(k) { for (const [min, name] of RANKS) if (k >= min) return name; return 'Sin rango'; }
const r1 = x => Math.round(x * 10) / 10;

function analyze(r, now) {
  const kills = Number(r.kills) || 0, hs = Number(r.hs) || 0, hits = Number(r.hits) || 0;
  const playH = (Number(r.play) || 0) / HOUR, ageD = (now - Number(r.created)) / DAY;
  const kph = playH > 0.02 ? kills / playH : 0;
  const acc = hits > 0 ? hs / hits : 0;
  const flags = [];
  if (kills >= 100000 && ageD < RULES.topDays) flags.push('Top global en menos de ' + RULES.topDays + ' días');
  if (kills >= RULES.fastKills && ageD < RULES.fastDays) flags.push('Mucho progreso en menos de ' + RULES.fastDays + ' días');
  if (playH >= RULES.minPlayH && kph > RULES.maxKph) flags.push('Ritmo de bajas muy alto (' + Math.round(kph) + ' por hora)');
  if (hits >= RULES.minHits && acc > RULES.maxAcc) flags.push('Headshots casi perfectos (' + Math.round(acc * 100) + '%)');
  if (kills >= RULES.fastKills && playH < RULES.minPlayH) flags.push('Bajas sin tiempo de juego');
  return {
    uid: String(r.uid || 0).padStart(8, '0'), n: r.name, email: r.email || '', created: Number(r.created),
    age_days: r1(ageD), rank: rankOf(kills), kills, bw: Number(r.bw) || 0, hs, hits, shots: Number(r.shots) || 0,
    hs_pct: hits > 0 ? Math.round(acc * 100) : 0, deaths: Number(r.deaths) || 0, matches: Number(r.matches) || 0,
    games: Number(r.games) || 0, boss: Number(r.boss) || 0, play_h: r1(playH), kills_per_hour: Math.round(kph),
    pts: Number(r.pts) || 0, best: Number(r.best) || 0, rounds: Number(r.rounds) || 0,
    flags, score: flags.length * 10 + Math.min(kph / 1000, 20)
  };
}

async function who(pool, token) {
  const r = await pool.query('SELECT name_lc, name FROM users WHERE token=$1', [String(token || '')]);
  return r.rows[0] || null;
}

async function route(url, req, res, pool, h) {
  const p = url.pathname;
  if (!['/api/rewards/warnings', '/api/rewards/stats/edit', '/api/rewards/stats/edits'].includes(p)) return false;
  const b = await h.readBody(req);
  const me = await who(pool, b.token);
  if (!me) { h.send(res, 401, { err: 'Sesión no válida.' }); return true; }
  if (!OWNERS.includes(me.name_lc)) { h.send(res, 403, { err: 'Solo el dueño puede usar esto.' }); return true; }
  const now = Date.now();

  if (p === '/api/rewards/warnings') {
    const rows = (await pool.query(`SELECT uid, name, email, created, kills, bw, hs, shots, hits, deaths, matches, games, boss, play, pts, rounds, best
      FROM users ORDER BY kills DESC LIMIT 500`)).rows;
    // los dueños no se marcan como sospechosos
    const list = rows.map(r => {
      const x = analyze(r, now);
      if (OWNERS.includes(String(r.name).toLowerCase())) { x.flags = []; x.score = 0; }
      return x;
    }).sort((a, b) => b.score - a.score || b.kills - a.kills);
    h.send(res, 200, { list, rules: RULES, flagged: list.filter(x => x.flags.length).length }); return true;
  }

  if (p === '/api/rewards/stats/edits') {
    const rows = (await pool.query('SELECT by_name, target, changes, created FROM stat_edits ORDER BY id DESC LIMIT 50')).rows;
    h.send(res, 200, { list: rows.map(r => ({ by: r.by_name, target: r.target, changes: JSON.parse(r.changes), t: Number(r.created) })) }); return true;
  }

  // /api/rewards/stats/edit: { uid | name, changes: { kills: 123, play: 3600000, ... } }
  const changes = {};
  for (const f of EDIT_FIELDS) {
    if (b.changes && b.changes[f] !== undefined && b.changes[f] !== '') {
      const v = Math.floor(Number(b.changes[f]));
      if (!Number.isFinite(v) || v < 0 || v > 1e12) { h.send(res, 400, { err: 'Valor no válido en ' + f + '.' }); return true; }
      changes[f] = v;
    }
  }
  if (!Object.keys(changes).length) { h.send(res, 400, { err: 'No hay cambios que guardar.' }); return true; }
  const uid = parseInt(String(b.uid || '').replace(/\D/g, ''), 10) || 0;
  const name = String(b.name || '').trim().toLowerCase();
  const target = uid ? await pool.query('SELECT name_lc, name FROM users WHERE uid=$1', [uid]) : await pool.query('SELECT name_lc, name FROM users WHERE name_lc=$1', [name]);
  const t = target.rows[0];
  if (!t) { h.send(res, 404, { err: 'Cuenta no encontrada.' }); return true; }
  if (OWNERS.includes(t.name_lc) && me.name_lc !== t.name_lc) { h.send(res, 400, { err: 'No se pueden editar las estadísticas de un dueño.' }); return true; }
  const keys = Object.keys(changes);
  const sets = keys.map((k, i) => k + '=$' + (i + 2)).join(', ');
  await pool.query('UPDATE users SET ' + sets + ' WHERE name_lc=$1', [t.name_lc, ...keys.map(k => changes[k])]);
  await pool.query('INSERT INTO stat_edits (by_name, target, changes, created) VALUES ($1,$2,$3,$4)', [me.name, t.name, JSON.stringify(changes), now]);
  h.send(res, 200, { ok: true, name: t.name, changes }); return true;
}

module.exports = { init, route, analyze, RULES };
