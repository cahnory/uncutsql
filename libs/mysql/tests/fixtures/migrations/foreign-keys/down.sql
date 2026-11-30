-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.
ALTER TABLE c DROP FOREIGN KEY added, DROP FOREIGN KEY by_id, DROP FOREIGN KEY by_code;
ALTER TABLE p DROP INDEX `code`, DROP INDEX code_only, ADD UNIQUE KEY `code` (`code`);
ALTER TABLE c DROP INDEX by_code, DROP INDEX by_id, ADD INDEX dropped (q_id), ADD INDEX by_code (p_code), ADD INDEX by_id (p_id);
ALTER TABLE c ADD CONSTRAINT by_id FOREIGN KEY (p_id) REFERENCES p (id), ADD CONSTRAINT by_code FOREIGN KEY (p_code) REFERENCES p (`code`), ADD CONSTRAINT dropped FOREIGN KEY (q_id) REFERENCES p (id);
