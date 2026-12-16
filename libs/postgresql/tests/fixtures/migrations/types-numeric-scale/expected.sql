-- WARNING: Dropping column public.t.gone removes its data.
BEGIN;
ALTER TABLE public.t DROP COLUMN gone;
ALTER TABLE public.t ADD COLUMN added NUMERIC(4, -3);
ALTER TABLE public.t ALTER COLUMN n TYPE NUMERIC(9, -2) USING n::NUMERIC(9, -2);
COMMIT;
