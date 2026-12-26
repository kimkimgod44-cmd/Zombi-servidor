-- REQUIERE RESPALDO Y APROBACIÓN EXPLÍCITA ANTES DE EJECUTARSE EN NEON.
-- Asigna solo los dos IDs conocidos y solo si están vacíos o ya coinciden.
-- No toca el usuario de pruebas (#3): su username debe confirmarse primero.
BEGIN;

DO $$
DECLARE
  yumi_count INTEGER;
  kary_count INTEGER;
BEGIN
  SELECT COUNT(*) INTO yumi_count
  FROM public.users WHERE lower(username) = 'yumikikt';
  SELECT COUNT(*) INTO kary_count
  FROM public.users WHERE lower(username) = 'kary305';

  IF yumi_count <> 1 OR kary_count <> 1 THEN
    RAISE EXCEPTION 'Se esperaba exactamente una cuenta YumiTikt y una Kary305.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.users
    WHERE player_id = 'CX-CAR0-LlNA--01' AND lower(username) <> 'yumikikt'
  ) OR EXISTS (
    SELECT 1 FROM public.users
    WHERE player_id = 'CX-0000-0002' AND lower(username) <> 'kary305'
  ) THEN
    RAISE EXCEPTION 'Uno de los IDs esperados ya pertenece a otra cuenta.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.users
    WHERE lower(username) = 'yumikikt'
      AND player_id IS NOT NULL
      AND player_id <> 'CX-CAR0-LlNA--01'
  ) OR EXISTS (
    SELECT 1 FROM public.users
    WHERE lower(username) = 'kary305'
      AND player_id IS NOT NULL
      AND player_id <> 'CX-0000-0002'
  ) THEN
    RAISE EXCEPTION 'Una cuenta ya tiene un ID distinto; revisar manualmente antes de continuar.';
  END IF;

  UPDATE public.users
  SET player_id = 'CX-CAR0-LlNA--01'
  WHERE lower(username) = 'yumikikt' AND player_id IS NULL;

  UPDATE public.users
  SET player_id = 'CX-0000-0002'
  WHERE lower(username) = 'kary305' AND player_id IS NULL;
END $$;

COMMIT;
