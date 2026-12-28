-- WARNING: Function public.big_plus(bigint, integer) is dropped and created: its owner and privileges are written again as the schema files declare them
-- WARNING: Function public.big_total(integer) is dropped and created: its owner and privileges are written again as the schema files declare them
BEGIN;
DROP AGGREGATE public.big_total(INTEGER) RESTRICT;
DROP FUNCTION public.big_plus(BIGINT, INTEGER) RESTRICT;
CREATE FUNCTION public.big_plus(x BIGINT, y INTEGER) RETURNS BIGINT LANGUAGE sql IMMUTABLE AS $$ SELECT coalesce(x, 0) + y $$;
CREATE AGGREGATE public.big_total(INTEGER) (SFUNC = public.big_plus, STYPE = BIGINT);
COMMIT;
