CREATE EXTENSION pg_trgm;
CREATE TABLE ledger (id integer NOT NULL, code text NOT NULL);
CREATE FUNCTION touched() RETURNS integer LANGUAGE sql AS 'SELECT 1';
