-- PostgreSQL: function f() does not exist; it is created after the table.
CREATE TABLE t (a integer DEFAULT f());
CREATE FUNCTION f() RETURNS integer LANGUAGE sql AS 'SELECT 1';
