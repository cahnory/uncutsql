-- WARNING: Rebuilding table main.d copies every row (it is renamed while it holds a foreign key).
-- WARNING: Rebuilding table main.e copies every row (it references main.q, which gets a change that foreign keys block).
BEGIN;
CREATE TEMPORARY TABLE "__uncutsql_copy_1" AS SELECT id, p FROM main.c;
CREATE TEMPORARY TABLE "__uncutsql_copy_2" AS SELECT id, q FROM main.e;
DROP TABLE main.e;
DROP TABLE main.c;
ALTER TABLE main.q RENAME TO r;
CREATE TABLE main.d (
  id INTEGER,
  p INTEGER,
  FOREIGN KEY (p) REFERENCES main.p (id)
);
CREATE TABLE main.e (
  id INTEGER,
  q INTEGER,
  FOREIGN KEY (q) REFERENCES main.r (id)
);
INSERT INTO main.d (id, p) SELECT id, p FROM temp."__uncutsql_copy_1";
INSERT INTO main.e (id, q) SELECT id, q FROM temp."__uncutsql_copy_2";
DROP TABLE temp."__uncutsql_copy_1";
DROP TABLE temp."__uncutsql_copy_2";
COMMIT;
