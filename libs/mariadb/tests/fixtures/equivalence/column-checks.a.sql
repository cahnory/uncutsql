CREATE TABLE t (a INT CHECK (a > 0), b INT CHECK (b > 0), c INT CHECK (c > 0));
-- A column CHECK is part of its column: redefining or dropping the column removes it.
ALTER TABLE t MODIFY COLUMN a BIGINT, CHANGE COLUMN b b INT CHECK (b > 1), DROP COLUMN c;
