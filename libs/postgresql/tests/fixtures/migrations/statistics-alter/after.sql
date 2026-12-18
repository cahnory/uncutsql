CREATE TABLE t (a integer, b integer, c integer);
CREATE STATISTICS st_target ON a, b FROM t;
ALTER STATISTICS st_target SET STATISTICS 200;
CREATE STATISTICS st_default ON a, c FROM t;
CREATE STATISTICS st_owner ON b, c FROM t;
ALTER STATISTICS st_owner OWNER TO pg_read_all_stats;
CREATE STATISTICS st_owned ON a, (b + c) FROM t;
CREATE STATISTICS st_same ON a, b, c FROM t;
ALTER STATISTICS st_same SET STATISTICS 0;
