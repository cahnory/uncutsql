-- PostgreSQL accepts this: lower('A') is the built-in, chosen by argument type. UncutSQL does not
-- infer types, so it asks for public.lower(…) or pg_catalog.lower(…).
CREATE FUNCTION lower(a integer[]) RETURNS text LANGUAGE sql IMMUTABLE AS 'SELECT ''x''';
CREATE TABLE t (a text DEFAULT lower('A'));
