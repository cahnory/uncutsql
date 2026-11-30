-- MySQL 8.4.13 InnoDB accepts SET DEFAULT and stores it; the subset leaves it out.
CREATE TABLE p (id INT PRIMARY KEY);
CREATE TABLE c (
  p_id INT DEFAULT 0,
  FOREIGN KEY (p_id) REFERENCES p (id) ON DELETE SET DEFAULT
);
