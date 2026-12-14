CREATE TABLE ledger (id integer NOT NULL, code text NOT NULL, note text);
CREATE UNIQUE INDEX ledger_by_id ON ledger (id);
CREATE INDEX ledger_by_text ON ledger (note, code);
ALTER TABLE ledger REPLICA IDENTITY USING INDEX ledger_by_id;
ALTER TABLE ledger CLUSTER ON ledger_by_text;
CREATE TABLE sheet (id integer NOT NULL, label text NOT NULL);
CREATE INDEX sheet_by_id ON sheet (id);
