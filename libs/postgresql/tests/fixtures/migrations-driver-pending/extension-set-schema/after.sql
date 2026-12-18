CREATE SCHEMA tools;
CREATE EXTENSION pg_trgm SCHEMA tools;
CREATE TABLE tools.ledger (id integer NOT NULL);
CREATE SEQUENCE tools.counter;
CREATE TYPE tools.level AS ENUM ('low', 'high');
ALTER EXTENSION pg_trgm ADD TABLE tools.ledger;
ALTER EXTENSION pg_trgm ADD SEQUENCE tools.counter;
ALTER EXTENSION pg_trgm ADD TYPE tools.level;
