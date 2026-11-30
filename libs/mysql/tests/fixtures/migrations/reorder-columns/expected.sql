-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.
ALTER TABLE t MODIFY COLUMN c INT DEFAULT 2 AFTER id, MODIFY COLUMN d INT DEFAULT 4 AFTER a, ALTER COLUMN e SET DEFAULT 9, ALTER COLUMN f DROP DEFAULT;
