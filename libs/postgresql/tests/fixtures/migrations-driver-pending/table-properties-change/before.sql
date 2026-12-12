CREATE TABLE ledger (id integer NOT NULL, code text NOT NULL, note text) WITH (fillfactor = 80, autovacuum_enabled = false);
CREATE UNIQUE INDEX ledger_by_code ON ledger (code);
CREATE INDEX ledger_by_note ON ledger (note);
CREATE INDEX ledger_by_id ON ledger (id);
ALTER TABLE ledger REPLICA IDENTITY USING INDEX ledger_by_code;
ALTER TABLE ledger CLUSTER ON ledger_by_note;
CREATE TABLE cache (id integer, value text) WITH (fillfactor = 70);
