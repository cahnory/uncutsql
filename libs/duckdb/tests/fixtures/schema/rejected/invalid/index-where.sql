CREATE TABLE t (id INTEGER, active BOOLEAN);
CREATE INDEX t_active ON t (id) WHERE active;
