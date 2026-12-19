CREATE FUNCTION eq(integer, integer) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT $1 = $2';
CREATE FUNCTION ne(integer, integer) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT $1 <> $2';
CREATE FUNCTION neg(integer) RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT -$1';
CREATE OPERATOR === (LEFTARG = integer, RIGHTARG = integer, FUNCTION = eq, NEGATOR = !==);
CREATE OPERATOR !== (LEFTARG = integer, RIGHTARG = integer, FUNCTION = ne, NEGATOR = ===);
CREATE OPERATOR @@@ (RIGHTARG = integer, FUNCTION = neg);
CREATE TABLE t (a integer, b integer);
CREATE VIEW v AS SELECT a FROM t WHERE a !== b;
