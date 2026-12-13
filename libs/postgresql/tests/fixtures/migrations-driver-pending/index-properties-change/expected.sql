BEGIN;
ALTER INDEX public.ledger_by_code SET (fillfactor = 90);
ALTER INDEX public.ledger_by_note RESET (deduplicate_items, fillfactor);
ALTER INDEX public.ledger_by_id SET (fillfactor = 80);
COMMIT;
