-- PostgreSQL forbids subqueries in generated column expressions.
CREATE TABLE t (a integer, b integer[] GENERATED ALWAYS AS (ARRAY(SELECT a)) STORED);
