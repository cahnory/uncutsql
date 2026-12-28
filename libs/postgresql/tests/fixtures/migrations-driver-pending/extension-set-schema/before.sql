CREATE SCHEMA tools;
CREATE EXTENSION pg_trgm;
CREATE TABLE ledger (id integer NOT NULL);
CREATE SEQUENCE counter;
CREATE TYPE level AS ENUM ('low', 'high');
ALTER EXTENSION pg_trgm ADD TABLE ledger;
ALTER EXTENSION pg_trgm ADD SEQUENCE counter;
ALTER EXTENSION pg_trgm ADD TYPE level;
