-- server-refused: a primary key cannot be a LIST column (P10).
CREATE TABLE t (tags VARCHAR[] PRIMARY KEY);
