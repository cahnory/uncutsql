CREATE FUNCTION s(integer) RETURNS SETOF integer LANGUAGE sql AS $$ SELECT generate_series(1, $1) $$;
CREATE FUNCTION t(integer) RETURNS SETOF integer LANGUAGE sql COST 7 ROWS 3 AS $$ SELECT generate_series(1, $1) $$;
