-- PostgreSQL: column "b" of relation "t" is a generated column.
CREATE TABLE t (a integer, b integer GENERATED ALWAYS AS (a + 1) STORED);
ALTER TABLE t ALTER COLUMN b SET DEFAULT 1;
