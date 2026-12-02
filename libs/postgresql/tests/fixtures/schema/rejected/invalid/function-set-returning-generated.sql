-- PostgreSQL: set-returning functions are not allowed in column generation expressions.
CREATE FUNCTION srf() RETURNS SETOF integer LANGUAGE sql IMMUTABLE AS 'SELECT 1';
CREATE TABLE t (a integer, b integer GENERATED ALWAYS AS (srf()) STORED);
