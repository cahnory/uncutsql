BEGIN;
ALTER TABLE public.ledger SET (fillfactor = 80);
ALTER TABLE public.audit REPLICA IDENTITY FULL;
ALTER TABLE public.cache SET (autovacuum_enabled = false, fillfactor = 70);
CREATE UNIQUE INDEX ledger_by_code ON public.ledger (code);
CREATE INDEX ledger_by_note ON public.ledger (note);
ALTER TABLE public.ledger REPLICA IDENTITY USING INDEX ledger_by_code;
ALTER TABLE public.ledger CLUSTER ON ledger_by_note;
COMMIT;
