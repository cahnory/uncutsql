-- PostgreSQL forbids subqueries in index expressions.
CREATE TABLE t (a integer);
CREATE INDEX i ON t (((SELECT 1) + a));
