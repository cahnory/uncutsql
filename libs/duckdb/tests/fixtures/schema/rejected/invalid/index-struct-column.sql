-- server-refused: an index key cannot be a STRUCT column (P10).
CREATE TABLE t (id INTEGER, point STRUCT(x DOUBLE, y DOUBLE));
CREATE INDEX t_point ON t (point);
