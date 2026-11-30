-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.
ALTER TABLE t DROP INDEX flip, DROP INDEX gone, DROP INDEX wide, RENAME INDEX old_name TO new_name, ADD UNIQUE KEY flip (c), ADD INDEX fresh ((a + b)), ADD INDEX pre (c(4) DESC), ADD UNIQUE KEY wide (a, c, b);
ALTER TABLE r DROP INDEX p_id, ADD INDEX px (p_id, x);
