-- PostgreSQL: CREATE VIEW specifies more column names than columns.
CREATE TABLE t (a integer);
CREATE VIEW v (x, y) AS SELECT a FROM t;
