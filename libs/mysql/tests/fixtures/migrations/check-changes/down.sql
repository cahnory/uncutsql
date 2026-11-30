-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.
ALTER TABLE t DROP CHECK bounded, DROP CHECK fresh, ADD CONSTRAINT bounded CHECK (b < 100), ADD CONSTRAINT gone CHECK (c <> 7);
