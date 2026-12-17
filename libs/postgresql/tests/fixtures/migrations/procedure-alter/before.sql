CREATE PROCEDURE p(v integer) LANGUAGE sql AS $$ SELECT v $$;
CREATE PROCEDURE q(v integer) LANGUAGE sql SECURITY DEFINER SET work_mem = '1MB' SET statement_timeout = 5 AS $$ SELECT v $$;
