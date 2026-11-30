-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.
-- WARNING: Dropping column created of t removes its data.
-- WARNING: Dropping column score of t removes its data.
-- WARNING: Dropping column flag of t removes its data.
ALTER TABLE t ADD CONSTRAINT __uncutsql_guard_1 CHECK (created IS NULL);
ALTER TABLE t ADD CONSTRAINT __uncutsql_guard_2 CHECK (score IS NULL);
ALTER TABLE t ADD CONSTRAINT __uncutsql_guard_3 CHECK (flag IS NULL);
DROP VIEW w, v;
ALTER TABLE t DROP COLUMN created, DROP COLUMN score, DROP COLUMN flag;
CREATE VIEW v AS SELECT * FROM t;
CREATE VIEW w AS SELECT id FROM v;
