CREATE TABLE t (a integer);
CREATE FUNCTION int_plus(integer, integer) RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT coalesce($1, 0) + coalesce($2, 0) $$;
CREATE FUNCTION to_big(integer) RETURNS bigint LANGUAGE sql IMMUTABLE AS $$ SELECT $1::bigint $$;
CREATE AGGREGATE total(integer) (SFUNC = int_plus, STYPE = integer, FINALFUNC = to_big, INITCOND = '0');
CREATE VIEW v AS SELECT total(a) AS s FROM t;
