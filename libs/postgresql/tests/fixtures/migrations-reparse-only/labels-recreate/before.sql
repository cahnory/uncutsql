CREATE FUNCTION f(x integer) RETURNS integer LANGUAGE sql AS 'select 1';
SECURITY LABEL FOR dummy ON FUNCTION f(integer) IS 'classified';
