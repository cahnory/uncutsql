BEGIN;
ALTER TABLE public.ledger REPLICA IDENTITY DEFAULT;
ALTER TABLE public.ledger SET WITHOUT CLUSTER;
DROP INDEX public.ledger_by_code;
DROP INDEX public.ledger_by_note;
ALTER TABLE public.ledger RESET (fillfactor);
ALTER TABLE public.audit REPLICA IDENTITY DEFAULT;
ALTER TABLE public.cache RESET (autovacuum_enabled, fillfactor);
COMMIT;
