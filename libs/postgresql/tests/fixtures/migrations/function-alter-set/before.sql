CREATE FUNCTION a() RETURNS integer LANGUAGE sql SET search_path = public SET work_mem = '1MB' AS $$ SELECT 1 $$;
CREATE FUNCTION b() RETURNS integer LANGUAGE sql SET work_mem = '2MB' SET statement_timeout = 5 AS $$ SELECT 2 $$;
CREATE FUNCTION c() RETURNS integer LANGUAGE sql AS $$ SELECT 3 $$;
