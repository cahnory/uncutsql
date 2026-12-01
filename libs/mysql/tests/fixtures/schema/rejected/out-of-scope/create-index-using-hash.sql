-- MySQL 8.4.13 accepts USING HASH with note 3502 and builds a BTREE (ADR 0020 Decision 2).
CREATE TABLE t (a INT);
CREATE INDEX i USING HASH ON t (a);
