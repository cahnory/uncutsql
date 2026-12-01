-- PostgreSQL: column "a" of relation "t" is an identity column.
CREATE TABLE t (a integer GENERATED ALWAYS AS IDENTITY);
ALTER TABLE t ALTER COLUMN a SET DEFAULT 1;
