CREATE TABLE t (
  a INT CHECK (a > 0),
  b INT,
  c INT,
  CONSTRAINT bounded CHECK (b < 100),
  CONSTRAINT gone CHECK (c <> 7)
);
