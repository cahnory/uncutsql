-- PostgreSQL: set-returning functions are not allowed in DEFAULT expressions.
CREATE FUNCTION srf() RETURNS SETOF integer LANGUAGE sql AS 'SELECT 1';
CREATE TABLE t (a integer DEFAULT srf());
