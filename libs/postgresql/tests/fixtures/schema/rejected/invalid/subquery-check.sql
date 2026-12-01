-- PostgreSQL forbids subqueries in CHECK constraints.
CREATE TABLE t (a integer CHECK (a IN (SELECT 1)));
