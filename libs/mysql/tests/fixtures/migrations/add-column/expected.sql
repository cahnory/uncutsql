-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.
DROP VIEW w, v;
ALTER TABLE t ADD COLUMN created INT NOT NULL FIRST, ADD COLUMN score INT NOT NULL DEFAULT 0 AFTER id, ADD COLUMN flag BOOLEAN AFTER label;
CREATE VIEW v AS SELECT * FROM t;
CREATE VIEW w AS SELECT id FROM v;
