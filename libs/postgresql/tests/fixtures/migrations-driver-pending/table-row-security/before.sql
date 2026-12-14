CREATE TABLE notes (id integer, body text);
CREATE TABLE ledger (id integer, code text);
ALTER TABLE ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger FORCE ROW LEVEL SECURITY;
CREATE TABLE audit (id integer);
ALTER TABLE audit ENABLE ROW LEVEL SECURITY;
CREATE TABLE plain (id integer);
