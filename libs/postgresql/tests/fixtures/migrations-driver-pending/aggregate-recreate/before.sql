CREATE TABLE t (a integer);
CREATE FUNCTION int_plus(integer, integer) RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT coalesce($1, 0) + coalesce($2, 0) $$;
CREATE AGGREGATE total(integer) (SFUNC = int_plus, STYPE = integer, INITCOND = '0');
CREATE VIEW v AS SELECT total(a) AS s FROM t;
