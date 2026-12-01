-- USING BTREE | HASH at both positions (ADR 0020 Decisions 1 and 2): HASH is mysql:using and
-- BTREE has no model value. A unique key keeps USING HASH only when it is too long for a BTREE,
-- where the server chooses HASH without being asked (ubody).
CREATE TABLE typed (
  id INT NOT NULL,
  a INT,
  b INT,
  c INT,
  d VARCHAR(10),
  note VARCHAR(800) CHARACTER SET utf8mb4,
  body TEXT,
  PRIMARY KEY USING BTREE (id),
  KEY ka USING HASH (a),
  KEY kb (b) using hash,
  CONSTRAINT uc UNIQUE uc USING BTREE (c),
  KEY kd (d(4), a) USING HASH,
  CONSTRAINT unote UNIQUE (note) USING HASH,
  UNIQUE KEY ubody (body)
);

CREATE INDEX iab USING HASH ON typed (a, b);
CREATE UNIQUE INDEX inote ON typed (note, c) USING HASH;
