CREATE TABLE t (a integer, b integer, c integer, d text);
CREATE STATISTICS st_kinds (ndistinct) ON a, b FROM t;
CREATE STATISTICS st_terms ON a, b FROM t;
CREATE STATISTICS st_expr ON a, (b + c) FROM t;
CREATE STATISTICS st_column ON a, d FROM t;
ALTER STATISTICS st_column SET STATISTICS 50;
CREATE STATISTICS st_gone ON b, c FROM t;
CREATE STATISTICS st_moved ON a, b FROM t;
CREATE TABLE u (a integer, b integer);
