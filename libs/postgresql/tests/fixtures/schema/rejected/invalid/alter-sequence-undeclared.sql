-- PostgreSQL: relation "s" does not exist.
CREATE TABLE t (a integer);
ALTER SEQUENCE s OWNED BY t.a;
