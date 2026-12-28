-- WARNING: Dropping column public.t.r removes its data.
-- WARNING: Function public.k(integer) is dropped and created: its owner and privileges are written again as the schema files declare them
-- WARNING: Function public.twice(integer) is dropped and created: its owner and privileges are written again as the schema files declare them
-- WARNING: Function public.k(integer) is dropped and created, so its dependents are rebuilt: generated column public.t.g, CHECK constraint t_k_check of public.t, index public.t_k_idx; recomputing a stored generated column rewrites its table
BEGIN;
DROP VIEW public.v;
DROP INDEX public.t_k_idx;
ALTER TABLE public.t DROP CONSTRAINT t_k_check;
ALTER TABLE public.t ALTER COLUMN a DROP DEFAULT;
ALTER TABLE public.t ALTER COLUMN g DROP NOT NULL;
ALTER TABLE public.t ALTER COLUMN g SET EXPRESSION AS (NULL::INTEGER);
ALTER TABLE public.t DROP COLUMN r;
DROP FUNCTION public.twice(INTEGER), public.k(INTEGER) RESTRICT;
CREATE FUNCTION public.k(INTEGER) RETURNS BIGINT LANGUAGE sql IMMUTABLE AS $$ SELECT $1 * 3 $$;
CREATE FUNCTION public.twice(n INTEGER DEFAULT public.k(1)) RETURNS INTEGER LANGUAGE sql IMMUTABLE AS $$ SELECT n * 2 $$;
ALTER TABLE public.t ALTER COLUMN a SET DEFAULT public.k(1);
ALTER TABLE public.t ALTER COLUMN g SET EXPRESSION AS (public.k(a));
ALTER TABLE public.t ALTER COLUMN g SET NOT NULL;
ALTER TABLE public.t ADD CONSTRAINT t_k_check CHECK (public.k(a) < 1000);
CREATE INDEX t_k_idx ON public.t (public.k(a));
CREATE VIEW public.v AS SELECT a, public.k(a) AS x FROM public.t;
COMMIT;
