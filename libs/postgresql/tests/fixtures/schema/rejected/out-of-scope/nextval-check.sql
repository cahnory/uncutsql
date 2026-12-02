CREATE SEQUENCE s;
CREATE TABLE t (a bigint CHECK (nextval('s') > 0));
