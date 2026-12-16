-- The type of a column as a function parameter or result type: table.column%TYPE.
CREATE TABLE t (a integer, b text[], c varchar(10));
CREATE FUNCTION f(r t.a%TYPE) RETURNS integer LANGUAGE sql AS $$SELECT 1$$;
CREATE FUNCTION public.g(x public.t.b%TYPE, y t.c%TYPE) RETURNS t.a%TYPE LANGUAGE sql AS $$SELECT 1$$;
CREATE FUNCTION h(z t.a%TYPE) RETURNS SETOF t.c%TYPE LANGUAGE sql AS $$SELECT 'x'::varchar$$;
CREATE FUNCTION k() RETURNS TABLE (a t.a%TYPE, b "t".b%TYPE) LANGUAGE sql AS $$SELECT 1, ARRAY['x']$$;
