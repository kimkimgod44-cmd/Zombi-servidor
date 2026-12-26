-- READ ONLY: revisar antes de ejecutar cualquier migración de IDs.
-- No modifica usuarios ni secuencias.
SELECT id, username, player_id,
       CASE lower(username)
         WHEN 'yumikikt' THEN 'CX-CAR0-LlNA--01'
         WHEN 'kary305' THEN 'CX-0000-0002'
         ELSE NULL
       END AS expected_player_id
FROM public.users
WHERE lower(username) IN ('yumikikt', 'kary305')
ORDER BY id;

-- Identifica cuentas sin ID para verificar manualmente el usuario de pruebas (#3).
SELECT id, username, player_id
FROM public.users
WHERE player_id IS NULL
ORDER BY id;
