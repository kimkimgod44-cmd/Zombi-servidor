-- Dead Horizon: vista previa de la migración de amistades heredadas.
-- SOLO LECTURA: funciona incluso antes de que existan from_user_id / to_user_id.
-- Los nombres ambiguos no se asignan automáticamente.

WITH unique_users AS (
  SELECT lower(username) AS username_key, MIN(id) AS user_id
  FROM public.users
  GROUP BY lower(username)
  HAVING COUNT(*) = 1
),
ambiguous_users AS (
  SELECT lower(username) AS username_key
  FROM public.users
  GROUP BY lower(username)
  HAVING COUNT(*) > 1
)
SELECT 'total_requests' AS category, COUNT(*)::bigint AS rows
FROM public.friend_requests

UNION ALL

SELECT 'from_user_id elegibles' AS category, COUNT(*)::bigint AS rows
FROM public.friend_requests fr
JOIN unique_users u ON lower(fr.from_name) = u.username_key
WHERE to_jsonb(fr)->>'from_user_id' IS NULL

UNION ALL

SELECT 'to_user_id elegibles' AS category, COUNT(*)::bigint AS rows
FROM public.friend_requests fr
JOIN unique_users u ON lower(fr.to_name) = u.username_key
WHERE to_jsonb(fr)->>'to_user_id' IS NULL

UNION ALL

SELECT 'from_name ambiguos (no se migran)' AS category, COUNT(DISTINCT fr.id)::bigint AS rows
FROM public.friend_requests fr
JOIN ambiguous_users u ON lower(fr.from_name) = u.username_key
WHERE to_jsonb(fr)->>'from_user_id' IS NULL

UNION ALL

SELECT 'to_name ambiguos (no se migran)' AS category, COUNT(DISTINCT fr.id)::bigint AS rows
FROM public.friend_requests fr
JOIN ambiguous_users u ON lower(fr.to_name) = u.username_key
WHERE to_jsonb(fr)->>'to_user_id' IS NULL;
