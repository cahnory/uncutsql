-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.
ALTER TABLE t MODIFY COLUMN a INT AFTER id, MODIFY COLUMN b INT AFTER a, ALTER COLUMN c SET DEFAULT 1, ALTER COLUMN d DROP DEFAULT, ALTER COLUMN e SET DEFAULT 1, ALTER COLUMN f SET DEFAULT 3;
