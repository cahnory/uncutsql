-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.
ALTER TABLE t DROP INDEX flip, DROP INDEX fresh, DROP INDEX pre, DROP INDEX wide, RENAME INDEX new_name TO old_name, ADD INDEX flip (c), ADD INDEX gone (b), ADD UNIQUE KEY wide (a, c);
ALTER TABLE r DROP INDEX px, ADD INDEX p_id (p_id);
