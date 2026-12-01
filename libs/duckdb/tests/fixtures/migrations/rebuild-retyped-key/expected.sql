-- WARNING: Rebuilding table main.p copies every row (column id changes type while a key, foreign key, CHECK or generation involves it).
-- WARNING: Changing column main.p.id from INTEGER to BIGINT: rows that do not convert fail the migration.
-- WARNING: Rebuilding table main.c copies every row (column p changes type while a key, foreign key, CHECK or generation involves it).
-- WARNING: Changing column main.c.p from INTEGER to BIGINT: rows that do not convert fail the migration.
BEGIN;
CREATE TEMPORARY TABLE "__uncutsql_copy_1" AS SELECT id, label FROM main.p;
CREATE TEMPORARY TABLE "__uncutsql_copy_2" AS SELECT id, p FROM main.c;
DROP TABLE main.c;
DROP TABLE main.p;
CREATE TABLE main.p (
  id BIGINT,
  label VARCHAR,
  PRIMARY KEY (id)
);
CREATE TABLE main.c (
  id INTEGER,
  p BIGINT,
  PRIMARY KEY (id),
  FOREIGN KEY (p) REFERENCES main.p (id)
);
INSERT INTO main.p (id, label) SELECT CAST(id AS BIGINT), label FROM temp."__uncutsql_copy_1";
INSERT INTO main.c (id, p) SELECT id, CAST(p AS BIGINT) FROM temp."__uncutsql_copy_2";
DROP TABLE temp."__uncutsql_copy_1";
DROP TABLE temp."__uncutsql_copy_2";
COMMIT;
