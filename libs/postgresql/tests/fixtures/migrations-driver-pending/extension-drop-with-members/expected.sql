-- WARNING: Dropping table public.ledger removes all its data.
BEGIN;
ALTER EXTENSION pg_trgm DROP FUNCTION public.kept();
DROP EXTENSION pg_trgm;
COMMIT;
