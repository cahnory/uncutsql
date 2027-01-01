-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.
ALTER TABLE p ADD CONSTRAINT __uncutsql_guard_1 CHECK (id >= -2147483648 AND id <= 2147483647);
ALTER TABLE c ADD CONSTRAINT __uncutsql_guard_2 CHECK (p_id >= -2147483648 AND p_id <= 2147483647);
ALTER TABLE c DROP FOREIGN KEY c_ibfk_1;
ALTER TABLE p DROP CHECK __uncutsql_guard_1, MODIFY COLUMN id INT NOT NULL;
ALTER TABLE c DROP CHECK __uncutsql_guard_2, DROP INDEX p_id, MODIFY COLUMN p_id INT, ADD INDEX p_id (p_id);
ALTER TABLE c ADD CONSTRAINT c_ibfk_1 FOREIGN KEY (p_id) REFERENCES p (id);
