-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.
-- WARNING: Changing the type of column s of t converts its values; the statement fails if a value does not fit.
-- WARNING: Column r of t becomes NOT NULL; the statement fails if a row holds NULL.
-- WARNING: Column id of seq becomes AUTO_INCREMENT; the server replaces its 0 and NULL values with generated ones.
ALTER TABLE t MODIFY COLUMN n BIGINT, MODIFY COLUMN s VARCHAR(10), MODIFY COLUMN r INT NOT NULL, MODIFY COLUMN ts DATETIME DEFAULT CURRENT_TIMESTAMP, MODIFY COLUMN g INT GENERATED ALWAYS AS (n + 2) VIRTUAL, MODIFY COLUMN st INT, MODIFY COLUMN p INT GENERATED ALWAYS AS (id * 3) STORED, ALTER COLUMN d SET DEFAULT 5, ALTER COLUMN e DROP DEFAULT;
ALTER TABLE seq MODIFY COLUMN id INT NOT NULL AUTO_INCREMENT;
