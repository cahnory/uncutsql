CREATE TABLE t (a integer, b integer);
CREATE UNIQUE INDEX i ON t (a) INCLUDE (b);
