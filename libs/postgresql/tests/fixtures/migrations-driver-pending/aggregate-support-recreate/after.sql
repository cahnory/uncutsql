CREATE FUNCTION big_plus(x bigint, y integer) RETURNS bigint LANGUAGE sql IMMUTABLE AS $$ SELECT coalesce(x, 0) + y $$;
CREATE AGGREGATE big_total(integer) (SFUNC = big_plus, STYPE = bigint);
