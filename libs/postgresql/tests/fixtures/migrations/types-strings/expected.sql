-- WARNING: Dropping column public.t.gone removes its data.
BEGIN;
ALTER TABLE public.t DROP COLUMN gone;
ALTER TABLE public.t ADD COLUMN added "char";
ALTER TABLE public.t ALTER COLUMN nc TYPE CHARACTER(10) USING nc::CHARACTER(10);
COMMIT;
