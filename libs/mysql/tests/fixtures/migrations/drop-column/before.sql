CREATE TABLE t (
  id INT PRIMARY KEY,
  a INT,
  b INT,
  c INT,
  g INT AS (b * 2),
  h INT AS (b + c) STORED,
  KEY ib (b),
  KEY iab (a, b),
  UNIQUE KEY ub (b, c)
);
