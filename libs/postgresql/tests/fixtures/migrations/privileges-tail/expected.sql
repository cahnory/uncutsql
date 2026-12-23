-- WARNING: Dropping column public.t.b removes its data.
BEGIN;
ALTER TABLE public.t DROP COLUMN b;
COMMIT;
