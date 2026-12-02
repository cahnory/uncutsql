-- PostgreSQL: set-returning functions are not allowed in check constraints.
CREATE FUNCTION srf() RETURNS SETOF integer LANGUAGE sql AS 'SELECT 1';
CREATE TABLE t (a integer CHECK (srf() > 0));
