-- WARNING: Setting NOT NULL on public.t.b fails if a row holds NULL.
BEGIN;
ALTER TABLE public.t ADD NOT NULL b NO INHERIT;
COMMIT;
