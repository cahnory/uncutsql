CREATE FUNCTION eq(integer, integer) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT $1 = $2';
CREATE OPERATOR === (LEFTARG = integer, RIGHTARG = integer, FUNCTION = eq);
CREATE TABLE t (a integer, b integer);
CREATE VIEW v AS SELECT a FROM t WHERE a = b;
