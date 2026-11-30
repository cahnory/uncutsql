CREATE TABLE t (
  id INT PRIMARY KEY,
  a INT,
  b INT,
  c VARCHAR(20),
  KEY old_name (a, b),
  KEY gone (b),
  KEY flip (c),
  UNIQUE KEY wide (a, c)
);
CREATE TABLE p (id INT PRIMARY KEY);
CREATE TABLE r (id INT PRIMARY KEY, p_id INT, x INT, FOREIGN KEY (p_id) REFERENCES p (id));
