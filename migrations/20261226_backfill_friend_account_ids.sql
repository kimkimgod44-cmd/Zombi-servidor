-- Dead Horizon: enlaza amistades heredadas con IDs inmutables.
-- Ejecutar manualmente después de respaldar Neon y revisar la vista previa.
-- Solo rellena IDs NULL cuando el username coincide con una única cuenta.
BEGIN;

ALTER TABLE public.friend_requests
  ADD COLUMN IF NOT EXISTS from_user_id INTEGER REFERENCES public.users(id) ON DELETE CASCADE;
ALTER TABLE public.friend_requests
  ADD COLUMN IF NOT EXISTS to_user_id INTEGER REFERENCES public.users(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS friend_requests_from_user_idx
  ON public.friend_requests (from_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS friend_requests_to_user_idx
  ON public.friend_requests (to_user_id, created_at DESC);

WITH unique_users AS (
  SELECT lower(username) AS username_key, MIN(id) AS user_id
  FROM public.users
  GROUP BY lower(username)
  HAVING COUNT(*) = 1
)
UPDATE public.friend_requests AS fr
SET from_user_id = u.user_id
FROM unique_users AS u
WHERE fr.from_user_id IS NULL
  AND lower(fr.from_name) = u.username_key;

WITH unique_users AS (
  SELECT lower(username) AS username_key, MIN(id) AS user_id
  FROM public.users
  GROUP BY lower(username)
  HAVING COUNT(*) = 1
)
UPDATE public.friend_requests AS fr
SET to_user_id = u.user_id
FROM unique_users AS u
WHERE fr.to_user_id IS NULL
  AND lower(fr.to_name) = u.username_key;

COMMIT;
