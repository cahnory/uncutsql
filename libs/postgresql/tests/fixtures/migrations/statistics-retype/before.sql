CREATE TABLE t (a integer, b integer, c text);
CREATE STATISTICS st_cols ON a, b FROM t;
ALTER STATISTICS st_cols SET STATISTICS 25;
ALTER STATISTICS st_cols OWNER TO pg_read_all_data;
CREATE STATISTICS st_expr ON (a + 1), lower(c) FROM t;
