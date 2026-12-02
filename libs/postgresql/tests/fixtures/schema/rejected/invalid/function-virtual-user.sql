-- PostgreSQL 18: generation expression uses user-defined function.
CREATE FUNCTION imm(a integer) RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT a';
CREATE TABLE t (a integer, b integer GENERATED ALWAYS AS (imm(a)) VIRTUAL);
