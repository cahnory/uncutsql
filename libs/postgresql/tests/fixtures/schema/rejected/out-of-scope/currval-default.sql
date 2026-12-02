CREATE SEQUENCE s;
CREATE TABLE t (a bigint DEFAULT currval('s'));
