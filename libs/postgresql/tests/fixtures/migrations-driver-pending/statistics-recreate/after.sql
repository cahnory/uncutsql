CREATE TABLE t (a integer, b integer, c integer);
CREATE STATISTICS st_kinds (dependencies) ON a, b FROM t;
CREATE STATISTICS st_terms ON a, b, c FROM t;
CREATE STATISTICS st_expr ON a, (b - c) FROM t;
CREATE STATISTICS st_column ON a, c FROM t;
ALTER STATISTICS st_column SET STATISTICS 50;
CREATE TABLE u (a integer, b integer);
CREATE STATISTICS st_moved ON a, b FROM u;
