-- WARNING: Rebuilding table main.t copies every row (it adds a Check constraint, it adds a ForeignKey constraint).
-- WARNING: Adding a CHECK on n to main.t fails the migration if a row violates it.
-- WARNING: Adding a foreign key on p to main.t fails the migration if a row violates it.
BEGIN;
CREATE TEMPORARY TABLE "__uncutsql_copy_1" AS SELECT id, n, p FROM main.t;
DROP TABLE main.t;
CREATE TABLE main.t (
  id INTEGER,
  n INTEGER,
  p INTEGER,
  CHECK (n > 0),
  FOREIGN KEY (p) REFERENCES main.p (id)
);
INSERT INTO main.t (id, n, p) SELECT id, n, p FROM temp."__uncutsql_copy_1";
DROP TABLE temp."__uncutsql_copy_1";
COMMIT;
