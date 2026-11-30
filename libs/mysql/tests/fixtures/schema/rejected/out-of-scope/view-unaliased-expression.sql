-- MySQL names the column `a+1` after its source text, which formatting would change.
CREATE TABLE t (a INT);

CREATE VIEW v AS SELECT a+1 FROM t;
