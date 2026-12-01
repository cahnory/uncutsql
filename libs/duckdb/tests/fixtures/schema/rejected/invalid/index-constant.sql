-- server-refused: an index must refer to a column of its table (P10).
CREATE TABLE t (id INTEGER);
CREATE INDEX t_one ON t ((1));
