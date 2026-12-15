CREATE TYPE pt AS (x integer, y integer);
ALTER TYPE pt OWNER TO pg_database_owner;
CREATE TABLE shape (id integer PRIMARY KEY, at pt);
