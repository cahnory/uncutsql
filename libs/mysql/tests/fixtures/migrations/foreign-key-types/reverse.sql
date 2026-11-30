-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.
-- WARNING: Changing the type of column id of p converts its values; the statement fails if a value does not fit.
-- WARNING: Changing the type of column p_id of c converts its values; the statement fails if a value does not fit.
ALTER TABLE c DROP FOREIGN KEY c_ibfk_1;
ALTER TABLE p MODIFY COLUMN id INT NOT NULL;
ALTER TABLE c DROP INDEX p_id, MODIFY COLUMN p_id INT, ADD INDEX p_id (p_id);
ALTER TABLE c ADD CONSTRAINT c_ibfk_1 FOREIGN KEY (p_id) REFERENCES p (id);
