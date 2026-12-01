CREATE TABLE t (a integer);
CREATE INDEX i ON t USING hnsw (a);
