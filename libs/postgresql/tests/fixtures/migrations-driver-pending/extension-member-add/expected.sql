BEGIN;
CREATE SEQUENCE public.counter AS BIGINT;
ALTER EXTENSION pg_trgm ADD TABLE public.ledger;
ALTER EXTENSION pg_trgm ADD SEQUENCE public.counter;
ALTER EXTENSION pg_trgm ADD FUNCTION public.touched();
COMMIT;
