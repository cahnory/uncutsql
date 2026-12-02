-- PostgreSQL: generation expression is not immutable.
CREATE SEQUENCE s;
CREATE TABLE t (a bigint GENERATED ALWAYS AS (nextval('s')) STORED);
