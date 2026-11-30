-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.
-- WARNING: Column a of n becomes NOT NULL; the statement fails if a row holds NULL.
ALTER TABLE t DROP PRIMARY KEY, ADD PRIMARY KEY (a, b);
ALTER TABLE n MODIFY COLUMN a INT NOT NULL, ADD PRIMARY KEY (a);
ALTER TABLE d DROP PRIMARY KEY, MODIFY COLUMN a INT;
