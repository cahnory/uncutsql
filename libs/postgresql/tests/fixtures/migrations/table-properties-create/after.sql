CREATE TABLE keep (id integer PRIMARY KEY);
CREATE TABLE scratch (id integer NOT NULL, note text) WITH (fillfactor = 70, autovacuum_enabled = false);
CREATE TABLE ledger (id integer NOT NULL, code text NOT NULL, note text) USING heap WITH (fillfactor = 80) TABLESPACE pg_default;
CREATE UNIQUE INDEX ledger_by_code ON ledger (code);
CREATE INDEX ledger_by_note ON ledger (note);
ALTER TABLE ledger REPLICA IDENTITY USING INDEX ledger_by_code;
ALTER TABLE ledger CLUSTER ON ledger_by_note;
CREATE TABLE audit (id integer);
ALTER TABLE audit REPLICA IDENTITY FULL;
