-- PostgreSQL accepts a view column as the owner; the model has no data a sequence could number.
CREATE TABLE t (a integer);
CREATE VIEW v AS SELECT a FROM t;
CREATE SEQUENCE s OWNED BY v.a;
