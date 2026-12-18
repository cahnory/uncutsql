CREATE FUNCTION bucket(n integer) RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT n / 10 $$;
CREATE TABLE t (a integer, b integer);
CREATE STATISTICS st_fn ON bucket(a), b FROM t;
ALTER STATISTICS st_fn SET STATISTICS 30;
