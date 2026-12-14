CREATE TABLE ledger (id integer NOT NULL, code text NOT NULL);
CREATE INDEX ledger_by_expressions ON ledger (id, lower(code), upper(code));
ALTER INDEX ledger_by_expressions ALTER COLUMN 2 SET STATISTICS 500;
CREATE INDEX ledger_by_length ON ledger (length(code));
ALTER INDEX ledger_by_length ALTER COLUMN 1 SET STATISTICS 50;
