-- PostgreSQL forbids subqueries in DEFAULT expressions.
CREATE TABLE t (a integer DEFAULT (SELECT 1));
