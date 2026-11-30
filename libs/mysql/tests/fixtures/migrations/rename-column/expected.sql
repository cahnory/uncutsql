-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.
ALTER TABLE t RENAME COLUMN a TO total, CHANGE COLUMN b b2 INT AFTER id, MODIFY COLUMN g INT GENERATED ALWAYS AS (total + 1) VIRTUAL;
