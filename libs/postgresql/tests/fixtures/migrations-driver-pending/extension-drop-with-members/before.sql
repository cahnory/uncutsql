CREATE EXTENSION pg_trgm;
CREATE EXTENSION hstore;
CREATE TABLE ledger (id integer NOT NULL, code text NOT NULL);
CREATE INDEX ledger_by_code ON ledger (code);
CREATE FUNCTION touched() RETURNS integer LANGUAGE sql AS 'SELECT 1';
CREATE FUNCTION kept() RETURNS integer LANGUAGE sql AS 'SELECT 2';
ALTER EXTENSION pg_trgm ADD TABLE ledger;
ALTER EXTENSION pg_trgm ADD FUNCTION touched();
ALTER EXTENSION pg_trgm ADD FUNCTION kept();
