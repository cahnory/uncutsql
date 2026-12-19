CREATE FUNCTION big_plus(a bigint, b integer) RETURNS bigint LANGUAGE sql IMMUTABLE AS $$ SELECT coalesce(a, 0) + b $$;
CREATE AGGREGATE big_total(integer) (SFUNC = big_plus, STYPE = bigint);
