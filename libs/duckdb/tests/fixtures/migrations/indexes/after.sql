CREATE TABLE t (id INTEGER, a INTEGER, b VARCHAR);
CREATE UNIQUE INDEX t_id ON t (id);
CREATE INDEX t_new ON t (b);
CREATE INDEX t_lower ON t ((lower(b)));
CREATE INDEX t_keep ON t (a, b);
