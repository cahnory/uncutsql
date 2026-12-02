CREATE SEQUENCE s;
CREATE TABLE t (a bigint DEFAULT nextval(lower('S')::regclass));
