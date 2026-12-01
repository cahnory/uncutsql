-- WARNING: Rebuilding table main.c copies every row (it references main.p, which gets a change that foreign keys block).
-- WARNING: Rebuilding table main.c fails the migration if a row references a row of the same table, which DuckDB cannot refill in one statement.
-- WARNING: Rebuilding table main.g copies every row (it references main.c, which is rebuilt).
-- WARNING: Changing column main.p.a from INTEGER to BIGINT: rows that do not convert fail the migration.
BEGIN;
DROP VIEW main.v;
DROP INDEX main.c_p;
CREATE TEMPORARY TABLE "__uncutsql_copy_1" AS SELECT id, p, up FROM main.c;
CREATE TEMPORARY TABLE "__uncutsql_copy_2" AS SELECT id, c FROM main.g;
DROP TABLE main.g;
DROP TABLE main.c;
ALTER TABLE main.p ALTER COLUMN a SET DATA TYPE BIGINT;
CREATE TABLE main.c (
  id INTEGER,
  p INTEGER,
  up INTEGER,
  PRIMARY KEY (id),
  FOREIGN KEY (p) REFERENCES main.p (id),
  FOREIGN KEY (up) REFERENCES main.c (id)
);
CREATE TABLE main.g (
  id INTEGER,
  c INTEGER,
  FOREIGN KEY (c) REFERENCES main.c (id)
);
INSERT INTO main.c (id, p, up) SELECT id, p, up FROM temp."__uncutsql_copy_1";
INSERT INTO main.g (id, c) SELECT id, c FROM temp."__uncutsql_copy_2";
DROP TABLE temp."__uncutsql_copy_1";
DROP TABLE temp."__uncutsql_copy_2";
CREATE INDEX c_p ON main.c (p);
CREATE VIEW main.v AS SELECT c FROM g;
COMMIT;
