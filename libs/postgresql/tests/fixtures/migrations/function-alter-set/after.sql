CREATE FUNCTION a() RETURNS integer LANGUAGE sql SET search_path = public, pg_temp SET statement_timeout = 10 AS $$ SELECT 1 $$;
CREATE FUNCTION b() RETURNS integer LANGUAGE sql AS $$ SELECT 2 $$;
CREATE FUNCTION c() RETURNS integer LANGUAGE sql SET search_path = public AS $$ SELECT 3 $$;
