-- WARNING: Function public.k(integer) changes in place, so its dependents are rebuilt: generated column public.t.g, CHECK constraint t_k_check of public.t, index public.t_k_idx; recomputing a stored generated column rewrites its table
BEGIN;
DROP INDEX public.t_k_idx;
ALTER TABLE public.t DROP CONSTRAINT t_k_check;
CREATE FUNCTION public.added(n INTEGER) RETURNS INTEGER LANGUAGE plpgsql AS $$
BEGIN
  RETURN n + 1;
END;
$$;
CREATE OR REPLACE FUNCTION public.k(INTEGER) RETURNS INTEGER LANGUAGE sql IMMUTABLE AS $$ SELECT $1 * 3 $$;
CREATE OR REPLACE FUNCTION public.label(n INTEGER DEFAULT 1) RETURNS TEXT LANGUAGE sql STABLE PARALLEL SAFE COST 5 AS $$ SELECT 'n' || n $$;
ALTER TABLE public.t ALTER COLUMN g SET EXPRESSION AS (public.k(a));
DROP FUNCTION public.gone() RESTRICT;
ALTER TABLE public.t ADD CONSTRAINT t_k_check CHECK (public.k(a) < 1000);
CREATE INDEX t_k_idx ON public.t (public.k(a));
COMMIT;
