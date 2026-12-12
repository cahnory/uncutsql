CREATE TABLE ledger (id integer NOT NULL, code text NOT NULL, note text) WITH (fillfactor = 90, toast_tuple_target = 4096);
CREATE UNIQUE INDEX ledger_by_code ON ledger (code);
CREATE INDEX ledger_by_note ON ledger (note);
CREATE INDEX ledger_by_id ON ledger (id);
ALTER TABLE ledger REPLICA IDENTITY FULL;
ALTER TABLE ledger CLUSTER ON ledger_by_id;
CREATE TABLE cache (id integer, value text) WITH (fillfactor = 60);
