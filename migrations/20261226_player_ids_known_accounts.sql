-- REQUIERE RESPALDO Y APROBACIÓN EXPLÍCITA ANTES DE EJECUTARSE EN NEON.
-- Solo actualiza player_id para las tres cuentas identificadas en la rama aislada:
-- YumiTikt (handle) / Yumi-Creador (apodo), Kary305 y Test.
-- No cambia contraseñas, correo, username, handle, monedas ni progreso.
BEGIN;

DO $do$
DECLARE
  yumi_count INTEGER;
  kary_count INTEGER;
  test_count INTEGER;
BEGIN
  SELECT COUNT(*) INTO yumi_count
  FROM public.users
  WHERE lower(handle) = 'yumitikt' AND lower(username) = 'yumi-creador';

  SELECT COUNT(*) INTO kary_count
  FROM public.users
  WHERE lower(username) = 'kary305' AND lower(handle) = 'kary_shaska945';

  SELECT COUNT(*) INTO test_count
  FROM public.users
  WHERE lower(username) = 'test' AND lower(handle) = 'test';

  IF yumi_count <> 1 OR kary_count <> 1 OR test_count <> 1 THEN
    RAISE EXCEPTION 'No coincide exactamente el conjunto esperado de tres cuentas; abortando sin cambios.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.users
    WHERE (lower(handle) = 'yumitikt' AND lower(username) = 'yumi-creador'
           AND (player_id IS NULL OR player_id NOT IN ('CX-CAR0-LlNA', 'CX-CAR0-LlNA--01')))
       OR (lower(username) = 'kary305' AND lower(handle) = 'kary_shaska945'
           AND (player_id IS NULL OR player_id NOT IN ('CX-2BR7-TPEC', 'CX-0000-0002')))
       OR (lower(username) = 'test' AND lower(handle) = 'test'
           AND (player_id IS NULL OR player_id NOT IN ('CX-A9CT-NPZX', 'CX-0000-0003')))
  ) THEN
    RAISE EXCEPTION 'Un ID actual no coincide con el valor auditado; revisar manualmente.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.users
    WHERE player_id IN ('CX-CAR0-LlNA--01', 'CX-0000-0002', 'CX-0000-0003')
      AND NOT (
        (lower(handle) = 'yumitikt' AND lower(username) = 'yumi-creador'
         AND player_id = 'CX-CAR0-LlNA--01')
        OR (lower(username) = 'kary305' AND lower(handle) = 'kary_shaska945'
            AND player_id = 'CX-0000-0002')
        OR (lower(username) = 'test' AND lower(handle) = 'test'
            AND player_id = 'CX-0000-0003')
      )
  ) THEN
    RAISE EXCEPTION 'Uno de los IDs destino ya pertenece a otra cuenta; abortando.';
  END IF;

  UPDATE public.users
  SET player_id = 'CX-CAR0-LlNA--01'
  WHERE lower(handle) = 'yumitikt'
    AND lower(username) = 'yumi-creador'
    AND player_id = 'CX-CAR0-LlNA';

  UPDATE public.users
  SET player_id = 'CX-0000-0002'
  WHERE lower(username) = 'kary305'
    AND lower(handle) = 'kary_shaska945'
    AND player_id = 'CX-2BR7-TPEC';

  UPDATE public.users
  SET player_id = 'CX-0000-0003'
  WHERE lower(username) = 'test'
    AND lower(handle) = 'test'
    AND player_id = 'CX-A9CT-NPZX';
END $do$;

-- Reserva el siguiente ID automático después de las cuentas #2 y #3.
CREATE SEQUENCE IF NOT EXISTS public.player_id_seq START WITH 4 INCREMENT BY 1;
SELECT setval(
  'public.player_id_seq',
  GREATEST((SELECT last_value FROM public.player_id_seq), 3),
  (SELECT is_called FROM public.player_id_seq)
);

COMMIT;
