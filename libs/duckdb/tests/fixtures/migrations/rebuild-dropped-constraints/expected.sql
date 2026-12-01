-- WARNING: Rebuilding table main.t copies every row (it removes or changes a PrimaryKey constraint, it removes or changes a Unique constraint, it removes or changes a Check constraint, it removes or changes a ForeignKey constraint, column id leaves the primary key).
BEGIN;
CREATE TEMPORARY TABLE "__uncutsql_copy_1" AS SELECT id, code, n, p FROM main.t;
DROP TABLE main.t;
CREATE TABLE main.t (
  id INTEGER,
  code VARCHAR,
  n INTEGER,
  p INTEGER
);
INSERT INTO main.t (id, code, n, p) SELECT id, code, n, p FROM temp."__uncutsql_copy_1";
DROP TABLE temp."__uncutsql_copy_1";
COMMIT;
