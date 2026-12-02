CREATE FUNCTION f(a anyelement) RETURNS anyelement LANGUAGE sql AS $$SELECT $1$$;
