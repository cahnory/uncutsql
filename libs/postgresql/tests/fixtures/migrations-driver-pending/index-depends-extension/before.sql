CREATE EXTENSION pg_trgm;
CREATE TABLE ledger (id integer NOT NULL, code text NOT NULL);
CREATE INDEX ledger_by_code ON ledger (code);
CREATE INDEX ledger_by_id ON ledger (id);
ALTER INDEX ledger_by_id DEPENDS ON EXTENSION pg_trgm;
