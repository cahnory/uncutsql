-- WARNING: Rebuilding table main.t copies every row (its column order changes).
BEGIN;
DROP VIEW main.v;
CREATE TEMPORARY TABLE "__uncutsql_copy_1" AS SELECT id, a, b FROM main.t;
DROP TABLE main.t;
CREATE TABLE main.t (
  b INTEGER,
  id INTEGER,
  a VARCHAR,
  PRIMARY KEY (id)
);
INSERT INTO main.t (b, id, a) SELECT b, id, a FROM temp."__uncutsql_copy_1";
DROP TABLE temp."__uncutsql_copy_1";
CREATE VIEW main.v AS SELECT a, b FROM t;
COMMIT;
