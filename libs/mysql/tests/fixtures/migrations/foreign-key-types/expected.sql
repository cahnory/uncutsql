-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.
ALTER TABLE c DROP FOREIGN KEY c_ibfk_1;
ALTER TABLE p MODIFY COLUMN id BIGINT NOT NULL;
ALTER TABLE c DROP INDEX p_id, MODIFY COLUMN p_id BIGINT, ADD INDEX p_id (p_id);
ALTER TABLE c ADD CONSTRAINT c_ibfk_1 FOREIGN KEY (p_id) REFERENCES p (id);
