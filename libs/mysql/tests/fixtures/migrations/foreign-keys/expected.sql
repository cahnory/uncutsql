-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.
ALTER TABLE c DROP FOREIGN KEY by_id, DROP FOREIGN KEY dropped, DROP FOREIGN KEY by_code;
ALTER TABLE p DROP INDEX `code`, ADD UNIQUE KEY `code` (`code`, id), ADD UNIQUE KEY code_only (`code`);
ALTER TABLE c DROP INDEX dropped, DROP INDEX by_code, DROP INDEX by_id, ADD INDEX by_code (p_code), ADD INDEX by_id (p_id);
ALTER TABLE c ADD CONSTRAINT by_id FOREIGN KEY (p_id) REFERENCES p (id) ON DELETE CASCADE, ADD CONSTRAINT by_code FOREIGN KEY (p_code) REFERENCES p (`code`), ADD CONSTRAINT added FOREIGN KEY (id) REFERENCES p (id);
