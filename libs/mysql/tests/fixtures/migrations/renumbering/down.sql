-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.
-- WARNING: CHECK t_chk_1 of t is recreated as t_chk_2, since the server cannot rename a constraint; its rows are checked again.
-- WARNING: Foreign key t_ibfk_1 of t is recreated as t_ibfk_2, since the server cannot rename a constraint; its rows are checked again.
ALTER TABLE t DROP FOREIGN KEY t_ibfk_1;
ALTER TABLE t DROP CHECK t_chk_1, DROP INDEX y, ADD INDEX x (x), ADD INDEX y (y), ADD CONSTRAINT t_chk_1 CHECK (a > 0), ADD CONSTRAINT t_chk_2 CHECK (b > 0);
ALTER TABLE t ADD CONSTRAINT t_ibfk_1 FOREIGN KEY (x) REFERENCES p (id), ADD CONSTRAINT t_ibfk_2 FOREIGN KEY (y) REFERENCES p (id);
