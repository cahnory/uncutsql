-- server-refused: a unique key cannot be a MAP column (P10).
CREATE TABLE t (id INTEGER, attributes MAP(VARCHAR, INTEGER), UNIQUE (id, attributes));
