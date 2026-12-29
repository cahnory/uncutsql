-- `a` and `b` inherit the new default; `c` declares its own charset and keeps it.
CREATE TABLE t (
  id INT PRIMARY KEY,
  a VARCHAR(10),
  b LONGTEXT NOT NULL,
  c VARCHAR(10) CHARACTER SET ascii,
  KEY a_idx (a)
) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
