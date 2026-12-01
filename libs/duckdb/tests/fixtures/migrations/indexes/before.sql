CREATE TABLE t (id INTEGER, a INTEGER, b VARCHAR);
CREATE INDEX t_id ON t (id);
CREATE INDEX t_a ON t (a);
CREATE INDEX t_old ON t (b);
CREATE INDEX t_keep ON t (a, b);
