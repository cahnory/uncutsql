CREATE TABLE ledger (id integer NOT NULL, code text NOT NULL, note text) WITH (fillfactor = 80);
CREATE UNIQUE INDEX ledger_by_code ON ledger (code);
CREATE INDEX ledger_by_note ON ledger (note);
ALTER TABLE ledger REPLICA IDENTITY USING INDEX ledger_by_code;
ALTER TABLE ledger CLUSTER ON ledger_by_note;
CREATE TABLE audit (id integer);
ALTER TABLE audit REPLICA IDENTITY FULL;
CREATE TABLE cache (id integer, value text) WITH (fillfactor = 70, autovacuum_enabled = false);
