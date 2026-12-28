CREATE EXTENSION pg_trgm;
CREATE TABLE ledger (id integer NOT NULL, code text NOT NULL);
CREATE FUNCTION touched() RETURNS integer LANGUAGE sql AS 'SELECT 1';
CREATE TYPE level AS ENUM ('low', 'high');
ALTER EXTENSION pg_trgm ADD TABLE ledger;
ALTER EXTENSION pg_trgm ADD FUNCTION touched();
ALTER EXTENSION pg_trgm ADD TYPE level;
