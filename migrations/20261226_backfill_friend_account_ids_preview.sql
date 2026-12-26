-- Dead Horizon: vista previa de la migración de amistades heredadas.
-- SOLO LECTURA: ejecutar antes de 20261226_backfill_friend_account_ids.sql.
-- No modifica ninguna fila. Los conteos elegibles deben revisarse antes de migrar.

WITH unique_users AS (
  SELECT lower(username) AS username_key, MIN(id) AS user_id
  FROM users
  GROUP BY lower(username)
  HAVING COUNT(*) = 1
),
ambiguous_users AS (
  SELECT lower(username) AS username_key
  FROM users
  GROUP BY lower(username)
  HAVING COUNT(*) > 1
)
SELECT 'from_user_id elegibles' AS category, COUNT(*)::bigint AS rows
FROM friend_requests fr
JOIN unique_users u ON lower(fr.from_name) = u.username_key
WHERE fr.from_user_id IS NULL

UNION ALL

SELECT 'to_user_id elegibles' AS category, COUNT(*)::bigint AS rows
FROM friend_requests fr
JOIN unique_users u ON lower(fr.to_name) = u.username_key
WHERE fr.to_user_id IS NULL

UNION ALL

SELECT 'from_name ambiguos (no se migran)' AS category, COUNT(DISTINCT fr.id)::bigint AS rows
FROM friend_requests fr
JOIN ambiguous_users u ON lower(fr.from_name) = u.username_key
WHERE fr.from_user_id IS NULL

UNION ALL

SELECT 'to_name ambiguos (no se migran)' AS category, COUNT(DISTINCT fr.id)::bigint AS rows
FROM friend_requests fr
JOIN ambiguous_users u ON lower(fr.to_name) = u.username_key
WHERE fr.to_user_id IS NULL;
