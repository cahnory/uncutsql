-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.
-- WARNING: CHECK t_chk_2 of t is recreated as t_chk_1, since the server cannot rename a constraint; its rows are checked again.
-- WARNING: Foreign key t_ibfk_2 of t is recreated as t_ibfk_1, since the server cannot rename a constraint; its rows are checked again.
ALTER TABLE t DROP FOREIGN KEY t_ibfk_1, DROP FOREIGN KEY t_ibfk_2;
ALTER TABLE t DROP CHECK t_chk_1, DROP CHECK t_chk_2, DROP INDEX x, DROP INDEX y, ADD INDEX y (y), ADD CONSTRAINT t_chk_1 CHECK (b > 0);
ALTER TABLE t ADD CONSTRAINT t_ibfk_1 FOREIGN KEY (y) REFERENCES p (id);
