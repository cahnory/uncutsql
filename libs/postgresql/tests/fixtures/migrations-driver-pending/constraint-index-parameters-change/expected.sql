BEGIN;
ALTER INDEX public.ledger_code_key RESET (fillfactor);
ALTER INDEX public.ledger_pkey SET (fillfactor = 90);
COMMIT;
