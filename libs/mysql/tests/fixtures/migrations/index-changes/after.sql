CREATE TABLE t (
  id INT PRIMARY KEY,
  a INT,
  b INT,
  c VARCHAR(20),
  KEY new_name (a, b),
  UNIQUE KEY flip (c),
  UNIQUE KEY wide (a, c, b),
  KEY fresh ((a + b)),
  KEY pre (c(4) DESC)
);
CREATE TABLE p (id INT PRIMARY KEY);
-- The new key covers the foreign key, so its supporting index p_id goes.
CREATE TABLE r (id INT PRIMARY KEY, p_id INT, x INT, KEY px (p_id, x), FOREIGN KEY (p_id) REFERENCES p (id));
