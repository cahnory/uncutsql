BEGIN;
ALTER INDEX public.ledger_by_code DEPENDS ON EXTENSION pg_trgm;
ALTER INDEX public.ledger_by_id NO DEPENDS ON EXTENSION pg_trgm;
COMMIT;
