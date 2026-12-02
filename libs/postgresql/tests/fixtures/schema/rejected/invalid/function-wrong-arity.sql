-- PostgreSQL: function f() does not exist; f takes one argument.
CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql AS 'SELECT a';
CREATE TABLE t (b integer DEFAULT f());
