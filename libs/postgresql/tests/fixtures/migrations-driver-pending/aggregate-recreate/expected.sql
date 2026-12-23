-- WARNING: Function public.total(integer) is dropped and created: its owner and privileges are written again as the schema files declare them
BEGIN;
DROP VIEW public.v;
DROP AGGREGATE public.total(INTEGER) RESTRICT;
CREATE FUNCTION public.to_big(INTEGER) RETURNS BIGINT LANGUAGE sql IMMUTABLE AS $$ SELECT $1::bigint $$;
CREATE AGGREGATE public.total(INTEGER) (SFUNC = public.int_plus, STYPE = INTEGER, FINALFUNC = public.to_big, INITCOND = '0');
CREATE VIEW public.v AS SELECT public.total(a) AS s FROM public.t;
COMMIT;
