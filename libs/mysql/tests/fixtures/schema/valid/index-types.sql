-- USING BTREE before and after the key parts (ADR 0020 Decision 1): kept as written, with no
-- model value, since BTREE is the InnoDB default.
CREATE TABLE typed (
  id INT NOT NULL,
  a INT,
  b INT,
  c INT,
  PRIMARY KEY USING BTREE (id),
  KEY ka USING BTREE (a),
  UNIQUE KEY ub (b) using btree,
  CONSTRAINT uc UNIQUE uc USING BTREE (c)
);

CREATE INDEX iab USING BTREE ON typed (a, b);
CREATE UNIQUE INDEX ica ON typed (c, a) USING BTREE;
