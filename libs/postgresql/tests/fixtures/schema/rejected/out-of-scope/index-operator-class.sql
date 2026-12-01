CREATE TABLE t (a integer);
CREATE INDEX i ON t USING brin (a int4_bloom_ops(false_positive_rate = 0.05));
