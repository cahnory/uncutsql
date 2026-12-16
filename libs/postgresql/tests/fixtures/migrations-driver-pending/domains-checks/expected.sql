BEGIN;
ALTER DOMAIN public.rules DROP CONSTRAINT gone;
ALTER DOMAIN public.rules DROP CONSTRAINT replaced;
ALTER DOMAIN public.rules DROP CONSTRAINT relaxed;
ALTER DOMAIN public.rules ADD CONSTRAINT replaced CHECK (value < 500);
ALTER DOMAIN public.rules VALIDATE CONSTRAINT pending;
ALTER DOMAIN public.rules ADD CONSTRAINT relaxed CHECK (value <> 9) NOT VALID;
ALTER DOMAIN public.rules ADD CONSTRAINT added CHECK (value <> 8) NOT VALID;
COMMIT;
