BEGIN;
CREATE INDEX ledger_by_length ON public.ledger (length(code));
ALTER INDEX public.ledger_by_length ALTER COLUMN 1 SET STATISTICS 50;
ALTER INDEX public.ledger_by_expressions ALTER COLUMN 2 SET STATISTICS 500;
ALTER INDEX public.ledger_by_expressions ALTER COLUMN 3 SET STATISTICS DEFAULT;
COMMIT;
