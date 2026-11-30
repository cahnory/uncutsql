-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.
ALTER TABLE t RENAME COLUMN b2 TO b, CHANGE COLUMN total a INT AFTER id, MODIFY COLUMN g INT GENERATED ALWAYS AS (a + 1) VIRTUAL;
