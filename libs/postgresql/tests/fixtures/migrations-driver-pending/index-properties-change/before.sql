CREATE TABLE ledger (id integer NOT NULL, code text NOT NULL, note text);
CREATE INDEX ledger_by_code ON ledger (code) WITH (fillfactor = 70);
CREATE INDEX ledger_by_note ON ledger (note) WITH (deduplicate_items = off, fillfactor = 60);
CREATE INDEX ledger_by_id ON ledger (id);
