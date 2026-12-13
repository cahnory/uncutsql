CREATE TABLE ledger (id integer NOT NULL, code text NOT NULL);
CREATE INDEX ledger_by_expressions ON ledger (id, lower(code), upper(code));
ALTER INDEX ledger_by_expressions ALTER COLUMN 3 SET STATISTICS 200;
