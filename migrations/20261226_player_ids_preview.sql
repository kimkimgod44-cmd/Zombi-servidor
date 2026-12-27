-- READ ONLY: no modifica usuarios ni secuencias.
-- Comprueba las tres identidades auditadas y los IDs de destino.

WITH expected(username, handle, current_player_id, expected_player_id) AS (
  VALUES
    ('Yumi-Creador', 'YumiTikt', 'CX-CAR0-LlNA', 'CX-CAR0-LlNA--01'),
    ('Kary305', 'kary_shaska945', 'CX-2BR7-TPEC', 'CX-0000-0002'),
    ('Test', 'Test', 'CX-A9CT-NPZX', 'CX-0000-0003')
)
SELECT
  e.username AS expected_apodo,
  e.handle AS expected_user,
  u.id AS account_row_id,
  u.username AS stored_apodo,
  u.handle AS stored_user,
  u.player_id AS current_player_id,
  e.expected_player_id,
  CASE
    WHEN u.id IS NULL THEN 'MISSING'
    WHEN u.player_id = e.expected_player_id THEN 'ALREADY_OK'
    WHEN u.player_id = e.current_player_id THEN 'READY'
    ELSE 'REVIEW'
  END AS migration_status
FROM expected e
LEFT JOIN public.users u
  ON lower(u.username) = lower(e.username)
 AND lower(u.handle) = lower(e.handle)
ORDER BY e.expected_player_id;

-- Confirma que los IDs de destino no están ocupados por otras cuentas.
SELECT player_id, COUNT(*) AS rows, STRING_AGG(username, ', ' ORDER BY username) AS apodos
FROM public.users
WHERE player_id IN ('CX-CAR0-LlNA--01', 'CX-0000-0002', 'CX-0000-0003')
GROUP BY player_id
ORDER BY player_id;

-- La secuencia debe reservar el siguiente ID automático a partir de CX-0000-0004.
SELECT to_regclass('public.player_id_seq') AS player_id_sequence;

SELECT schemaname, sequencename, last_value
FROM pg_sequences
WHERE schemaname = 'public' AND sequencename = 'player_id_seq';
