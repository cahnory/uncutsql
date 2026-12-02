-- WARNING: Function public.k(integer) changes in place, so its dependents are rebuilt: CHECK constraint t_k_check of public.t, index public.t_k_idx
BEGIN;
DROP INDEX public.t_k_idx;
ALTER TABLE public.t DROP CONSTRAINT t_k_check;
CREATE OR REPLACE FUNCTION public.k(INTEGER) RETURNS INTEGER LANGUAGE sql IMMUTABLE AS $$ SELECT $1 * 3 $$;
ALTER TABLE public.t ADD CONSTRAINT t_k_check CHECK (public.k(a) < 100);
CREATE INDEX t_k_idx ON public.t (public.k(a));
COMMIT;
