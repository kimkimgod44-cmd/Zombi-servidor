'use strict';

const { normalizeMatchLedger, mergeMatchLedgers } = require('./server-match-ledger.cjs');

async function saveMatchLedger(pool, userId, payload) {
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    throw new TypeError('La cuenta no es válida.');
  }
  const incoming = normalizeMatchLedger(payload);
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
    return merged;
  } catch (err) {
    if (client && transactionStarted) {
      try { await client.query('ROLLBACK'); } catch (_) { /* conservar el error original */ }
    }
    throw err;
  } finally {
    client?.release();
  }
}

module.exports = { saveMatchLedger };
