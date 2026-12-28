-- WARNING: Function public.one() is dropped and created: its owner and privileges are written again as the schema files declare them
-- WARNING: Function public.is_positive(integer) changes in place, so its dependents are rebuilt: check constraint positive_only of domain public.positive
-- WARNING: Function public.one() is dropped and created, so its dependents are rebuilt: the default of domain public.positive
BEGIN;
ALTER DOMAIN public.positive DROP CONSTRAINT positive_only;
ALTER DOMAIN public.positive DROP DEFAULT;
DROP FUNCTION public.one() RESTRICT;
ALTER FUNCTION public.is_positive(INTEGER) STABLE;
ALTER DOMAIN public.positive ADD CONSTRAINT positive_only CHECK (public.is_positive(value));
CREATE FUNCTION public.one() RETURNS BIGINT LANGUAGE sql IMMUTABLE AS $$SELECT 1$$;
ALTER DOMAIN public.positive SET DEFAULT public.one();
COMMIT;
