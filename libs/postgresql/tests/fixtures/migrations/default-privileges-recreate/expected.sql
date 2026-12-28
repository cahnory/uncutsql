-- WARNING: Function public.f() is dropped and created: its owner and privileges are written again as the schema files declare them
BEGIN;
-- Expand
ALTER TYPE public.e RENAME TO __uncutsql_old_e;
CREATE TYPE public.e AS ENUM ('a');
-- Fill: write the data step here.
-- Contract
DROP VIEW public.v;
DROP FUNCTION public.f() RESTRICT;
CREATE FUNCTION public.f() RETURNS BIGINT LANGUAGE sql AS $$ SELECT 1 $$;
DROP TYPE public.__uncutsql_old_e;
CREATE VIEW public.v AS SELECT 1::BIGINT AS a;
ALTER VIEW public.v OWNER TO uncutsql_def_o;
COMMIT;
