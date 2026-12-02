-- PostgreSQL: generation expression is not immutable.
CREATE FUNCTION vol(a integer) RETURNS integer LANGUAGE plpgsql AS 'BEGIN RETURN a; END';
CREATE TABLE t (a integer, b integer GENERATED ALWAYS AS (vol(a)) STORED);
