'use strict';

async function saveIdentityClaims(client, playerId, fields) {
  const id = String(playerId || '').trim();
  if (!id || !client || typeof client.query !== 'function') throw new TypeError('Valid player identity and database client are required');
  const entries = Object.entries(fields || {}).filter(([field]) => ['name', 'nick'].includes(field));
  if (!entries.length || entries.length !== Object.keys(fields || {}).length) {
    throw new TypeError('At least one valid identity field is required');
  }
  for (const [field, value] of entries) {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > 40) {
      throw new TypeError('Identity values must be non-empty and at most 40 characters');
    }
  }
  const changedFields = entries.map(([field]) => field);
  await client.query(
    'DELETE FROM identity_claims WHERE player_id = $1 AND field = ANY($2::text[])',
    [id, changedFields]
  );
  for (const [field, value] of entries) {
    await client.query(
      'INSERT INTO identity_claims (player_id, field, value) VALUES ($1, $2, $3)',
      [id, field, value.trim()]
    );
  }
}

module.exports = { saveIdentityClaims };
