-- WARNING: Function public.f() is dropped and created: its owner and privileges are written again as the schema files declare them
-- WARNING: Materialized view public.m is recreated: its contents are recomputed by the new query inside the migration transaction
BEGIN;
DROP VIEW public.v;
DROP MATERIALIZED VIEW public.m;
DROP FUNCTION public.f() RESTRICT;
CREATE FUNCTION public.f() RETURNS BIGINT LANGUAGE sql AS $$ SELECT 1 $$;
ALTER FUNCTION public.f() OWNER TO uncutsql_priv_o;
ALTER TABLE public.t ALTER COLUMN a TYPE BIGINT USING a::BIGINT;
CREATE VIEW public.v AS SELECT a FROM public.t;
ALTER VIEW public.v OWNER TO uncutsql_priv_o;
CREATE MATERIALIZED VIEW public.m AS SELECT a FROM public.t;
REVOKE EXECUTE ON FUNCTION public.f() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.f() TO uncutsql_priv_r;
GRANT SELECT ON TABLE public.m TO uncutsql_priv_r WITH GRANT OPTION;
GRANT SELECT ON TABLE public.v TO uncutsql_priv_r;
GRANT SELECT (a) ON TABLE public.v TO uncutsql_priv_s;
COMMIT;
