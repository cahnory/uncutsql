-- MariaDB 12.3.4 keeps PRIMARY KEY … USING HASH, but the primary key has no options map
-- (ADR 0020 Decision 2).
CREATE TABLE t (a INT NOT NULL, PRIMARY KEY (a) USING HASH);
