-- WARNING: Rebuilding table main.t copies every row (column g changes its generation).
BEGIN;
DROP INDEX main.t_a;
CREATE TEMPORARY TABLE "__uncutsql_copy_1" AS SELECT id, a, s FROM main.t;
DROP TABLE main.t;
CREATE TABLE main.t (
  id INTEGER,
  a INTEGER,
  g INTEGER GENERATED ALWAYS AS (a * 3) VIRTUAL,
  s VARCHAR,
  PRIMARY KEY (id)
);
INSERT INTO main.t (id, a, s) SELECT id, a, s FROM temp."__uncutsql_copy_1";
DROP TABLE temp."__uncutsql_copy_1";
CREATE INDEX t_a ON main.t (a);
COMMIT;
