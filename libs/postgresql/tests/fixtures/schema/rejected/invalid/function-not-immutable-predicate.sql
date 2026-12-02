-- PostgreSQL: functions in index predicate must be marked IMMUTABLE.
CREATE FUNCTION vol(a integer) RETURNS integer LANGUAGE plpgsql AS 'BEGIN RETURN a; END';
CREATE TABLE t (a integer);
CREATE INDEX i ON t (a) WHERE vol(a) > 0;
