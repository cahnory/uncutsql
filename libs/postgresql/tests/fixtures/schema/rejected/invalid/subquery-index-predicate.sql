-- PostgreSQL forbids subqueries in index predicates.
CREATE TABLE t (a integer);
CREATE INDEX i ON t (a) WHERE a NOT IN (SELECT 1);
