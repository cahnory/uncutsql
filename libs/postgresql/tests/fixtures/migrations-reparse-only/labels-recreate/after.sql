CREATE FUNCTION f(x integer) RETURNS bigint LANGUAGE sql AS 'select 1';
SECURITY LABEL FOR dummy ON FUNCTION f(integer) IS 'classified';
