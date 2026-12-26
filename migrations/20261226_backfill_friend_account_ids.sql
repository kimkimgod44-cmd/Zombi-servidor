-- Dead Horizon: enlaza amistades heredadas con IDs inmutables.
-- Ejecutar manualmente después de respaldar Neon. No borra ni cambia nombres/estados.
-- Solo rellena IDs NULL cuando el username coincide con una única cuenta.
BEGIN;

WITH unique_users AS (
  SELECT lower(username) AS username_key, MIN(id) AS user_id
  FROM users
  GROUP BY lower(username)
  HAVING COUNT(*) = 1
)
UPDATE friend_requests AS fr
SET from_user_id = u.user_id
FROM unique_users AS u
WHERE fr.from_user_id IS NULL
  AND lower(fr.from_name) = u.username_key;

WITH unique_users AS (
  SELECT lower(username) AS username_key, MIN(id) AS user_id
  FROM users
  GROUP BY lower(username)
  HAVING COUNT(*) = 1
)
UPDATE friend_requests AS fr
SET to_user_id = u.user_id
FROM unique_users AS u
WHERE fr.to_user_id IS NULL
  AND lower(fr.to_name) = u.username_key;

COMMIT;
