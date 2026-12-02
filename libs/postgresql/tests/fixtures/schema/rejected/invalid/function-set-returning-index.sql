-- PostgreSQL: set-returning functions are not allowed in index expressions.
CREATE FUNCTION srf() RETURNS SETOF integer LANGUAGE sql IMMUTABLE AS 'SELECT 1';
CREATE TABLE t (a integer);
CREATE INDEX i ON t ((srf()));
