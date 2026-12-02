-- PostgreSQL: function nothere() does not exist.
CREATE FUNCTION g(a integer DEFAULT nothere()) RETURNS integer LANGUAGE sql AS 'SELECT 1';
