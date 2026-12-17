CREATE PROCEDURE p(v integer) LANGUAGE sql AS $$ SELECT v $$;
CREATE PROCEDURE q(v integer) LANGUAGE sql AS $$ SELECT v $$;
CREATE FUNCTION f(integer) RETURNS integer LANGUAGE sql AS $$ SELECT $1 $$;
