-- PostgreSQL forbids subqueries in table CHECK constraints.
CREATE TABLE t (a integer, CHECK (EXISTS (SELECT 1)));
