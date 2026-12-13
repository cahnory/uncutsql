CREATE TABLE ledger (id integer NOT NULL, code text NOT NULL, note text);
CREATE INDEX ledger_by_code ON ledger (code) WITH (fillfactor = 90);
CREATE INDEX ledger_by_note ON ledger (note);
CREATE INDEX ledger_by_id ON ledger (id) WITH (fillfactor = 80);
