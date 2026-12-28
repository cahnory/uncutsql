CREATE PROCEDURE p(v integer) LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$ SELECT v $$;
CREATE PROCEDURE q(v integer) LANGUAGE sql AS $$ SELECT v $$;
