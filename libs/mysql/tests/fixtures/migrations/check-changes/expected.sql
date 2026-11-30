-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.
ALTER TABLE t DROP CHECK bounded, DROP CHECK gone, ADD CONSTRAINT bounded CHECK (b < 1000), ADD CONSTRAINT fresh CHECK (c >= 0);
