CREATE FUNCTION oset_step(integer, integer) RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT coalesce($1, 0) + $2 $$;
CREATE FUNCTION oset_fin(integer) RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT $1 $$;
CREATE AGGREGATE old_oset(ORDER BY integer) (SFUNC = oset_step, STYPE = integer, FINALFUNC = oset_fin);
