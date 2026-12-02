-- PostgreSQL: column "x" of relation "t" does not exist.
CREATE TABLE t (id integer);
CREATE SEQUENCE s OWNED BY t.x;
