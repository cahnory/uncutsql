-- PostgreSQL derives the name of an unnamed index; the model needs a stable key.
CREATE TABLE t (a integer);
CREATE INDEX ON t (a);
