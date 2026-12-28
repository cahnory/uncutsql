BEGIN;
ALTER EXTENSION pg_trgm DROP TABLE public.ledger;
ALTER EXTENSION pg_trgm DROP FUNCTION public.touched();
ALTER EXTENSION pg_trgm DROP TYPE public.level;
DROP TYPE public.level;
COMMIT;
