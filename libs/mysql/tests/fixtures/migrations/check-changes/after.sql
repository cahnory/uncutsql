-- A CHECK is kept, one changes under its name, one is dropped and one is added.
CREATE TABLE t (
  a INT CHECK (a > 0),
  b INT,
  c INT,
  CONSTRAINT bounded CHECK (b < 1000),
  CONSTRAINT fresh CHECK (c >= 0)
);
