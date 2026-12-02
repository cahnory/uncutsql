-- CREATE FUNCTION: sql and plpgsql bodies, overloads, defaults, OUT and TABLE results.
CREATE SCHEMA app;
CREATE FUNCTION add_one(a integer) RETURNS integer LANGUAGE sql AS 'SELECT a + 1';
CREATE FUNCTION add_one(a bigint) RETURNS bigint LANGUAGE sql IMMUTABLE STRICT AS $$SELECT a + 1$$;
CREATE FUNCTION app.greet(name text DEFAULT 'world', punctuation text = '!') RETURNS text
  LANGUAGE sql STABLE PARALLEL SAFE AS $body$SELECT 'hello ' || name || punctuation$body$;
CREATE FUNCTION app.pair(a integer, OUT x integer, OUT y text) LANGUAGE sql
  AS $$SELECT a, 'y'$$;
CREATE FUNCTION app.one_out(OUT x integer) LANGUAGE sql AS 'SELECT 1';
CREATE FUNCTION app.counter(INOUT total integer, step integer DEFAULT 1) LANGUAGE sql
  AS $$SELECT total + step$$;
CREATE FUNCTION app.series(n integer) RETURNS SETOF integer LANGUAGE sql ROWS 10
  AS $$SELECT generate_series(1, n)$$;
CREATE FUNCTION app.table_of(n integer) RETURNS TABLE (id integer, label text) LANGUAGE sql
  COST 5 ROWS 20 AS $$SELECT i, 'n' || i FROM generate_series(1, n) AS i$$;
CREATE FUNCTION app.sized(a varchar(10), b numeric(8, 2), c integer[]) RETURNS varchar(5)
  LANGUAGE sql AS $$SELECT a$$;
CREATE OR REPLACE FUNCTION add_one(a integer) RETURNS integer LANGUAGE sql AS 'SELECT a + 1';
