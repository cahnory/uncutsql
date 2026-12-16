-- WARNING: Function public.one() is dropped and created: privileges and ownership set outside uncutsql are lost
-- WARNING: Function public.is_positive(integer) changes in place, so its dependents are rebuilt: check constraint positive_only of domain public.positive
-- WARNING: Function public.one() is dropped and created, so its dependents are rebuilt: the default of domain public.positive
BEGIN;
ALTER DOMAIN public.positive DROP CONSTRAINT positive_only;
ALTER DOMAIN public.positive DROP DEFAULT;
DROP FUNCTION public.one() RESTRICT;
CREATE OR REPLACE FUNCTION public.is_positive(a INTEGER) RETURNS BOOLEAN LANGUAGE sql STABLE AS $$SELECT a > 0$$;
ALTER DOMAIN public.positive ADD CONSTRAINT positive_only CHECK (public.is_positive(value));
CREATE FUNCTION public.one() RETURNS BIGINT LANGUAGE sql IMMUTABLE AS $$SELECT 1$$;
ALTER DOMAIN public.positive SET DEFAULT public.one();
COMMIT;
