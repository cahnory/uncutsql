BEGIN;
ALTER TABLE public.ledger SET (fillfactor = 90, toast_tuple_target = 4096);
ALTER TABLE public.ledger RESET (autovacuum_enabled);
ALTER TABLE public.ledger REPLICA IDENTITY FULL;
ALTER TABLE public.cache SET (fillfactor = 60);
ALTER TABLE public.ledger CLUSTER ON ledger_by_id;
COMMIT;
