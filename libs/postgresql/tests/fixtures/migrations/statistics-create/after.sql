CREATE TABLE t (a integer, b integer, c text);
CREATE TABLE u (x integer, y integer);
CREATE FUNCTION bucket(n integer) RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT n / 10 $$;
CREATE STATISTICS st_ab ON a, b FROM t;
ALTER STATISTICS st_ab SET STATISTICS 500;
ALTER STATISTICS st_ab OWNER TO pg_read_all_data;
CREATE STATISTICS st_expr (ndistinct, mcv) ON a, (b + 1), lower(c) FROM t;
CREATE STATISTICS st_fn ON bucket(x), y FROM u;
