CREATE FUNCTION int_plus(integer, integer) RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT coalesce($1, 0) + coalesce($2, 0) $$;
CREATE AGGREGATE total(integer) (SFUNC = int_plus, STYPE = integer, INITCOND = '0');
ALTER AGGREGATE total(integer) OWNER TO pg_read_all_data;
