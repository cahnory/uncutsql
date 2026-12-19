-- WARNING: Function public.big_plus(bigint, integer) is dropped and created: privileges and ownership set outside uncutsql are lost
-- WARNING: Function public.big_total(integer) is dropped and created: privileges and ownership set outside uncutsql are lost
BEGIN;
DROP AGGREGATE public.big_total(INTEGER) RESTRICT;
DROP FUNCTION public.big_plus(BIGINT, INTEGER) RESTRICT;
CREATE FUNCTION public.big_plus(x BIGINT, y INTEGER) RETURNS BIGINT LANGUAGE sql IMMUTABLE AS $$ SELECT coalesce(x, 0) + y $$;
CREATE AGGREGATE public.big_total(INTEGER) (SFUNC = public.big_plus, STYPE = BIGINT);
COMMIT;
