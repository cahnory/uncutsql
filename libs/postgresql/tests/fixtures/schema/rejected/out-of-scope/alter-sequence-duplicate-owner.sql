-- PostgreSQL replaces the owner; the model gives a sequence one declared owner and never an override.
CREATE TABLE t (a integer, b integer);
CREATE SEQUENCE s OWNED BY t.a;
ALTER SEQUENCE s OWNED BY t.b;
