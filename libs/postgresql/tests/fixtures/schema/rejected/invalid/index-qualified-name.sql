-- PostgreSQL forbids qualifying an index name: the index lives in its table's schema.
CREATE TABLE t (a integer);
CREATE INDEX public.i ON t (a);
