CREATE TYPE e AS ENUM ('a', 'b');
CREATE FUNCTION fe(integer) RETURNS e LANGUAGE sql IMMUTABLE AS 'SELECT ''a''::e';
CREATE TABLE t (id integer PRIMARY KEY, v integer);
