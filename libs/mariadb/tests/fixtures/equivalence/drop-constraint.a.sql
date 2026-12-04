CREATE TABLE t (a INT, b INT, CHECK (a > 0), CHECK (b > 0), CONSTRAINT old CHECK (a < b));
-- A name the statement drops is free again.
ALTER TABLE t DROP CONSTRAINT old, DROP CONSTRAINT CONSTRAINT_1, ADD CHECK (a > 1);
ALTER TABLE t ADD COLUMN c INT CHECK (c > 0), ADD CHECK (c < 9);
