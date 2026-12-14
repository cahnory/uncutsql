-- WARNING: Dropping column public.t.gone removes its data.
BEGIN;
ALTER TABLE public.t DROP COLUMN gone;
ALTER TABLE public.t ADD COLUMN added INTERVAL HOUR TO MINUTE;
COMMIT;
