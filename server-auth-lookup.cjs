'use strict';

// Lookup by stable login identifiers first; nickname is a fallback only when unique.
async function findAuthUser(pool, identifier) {
  const ident = String(identifier || '').trim();
  if (!ident) return null;

  const primary = await pool.query(
    'SELECT * FROM users WHERE lower(handle) = lower($1) OR lower(email) = lower($1) LIMIT 2',
    [ident]
  );
  if (primary.rows.length === 1) return primary.rows[0];
  if (primary.rows.length > 1) return null;

  const nickname = await pool.query(
    'SELECT * FROM users WHERE lower(username) = lower($1) LIMIT 2',
    [ident]
  );
  return nickname.rows.length === 1 ? nickname.rows[0] : null;
}

module.exports = { findAuthUser };
