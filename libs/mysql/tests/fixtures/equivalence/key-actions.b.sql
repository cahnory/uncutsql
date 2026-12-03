CREATE TABLE p (id INT PRIMARY KEY, code CHAR(4) NOT NULL, UNIQUE KEY pc (code));
CREATE TABLE c (
  id INT NOT NULL,
  p INT,
  code CHAR(4),
  n INT NOT NULL CHECK (n > 0),
  PRIMARY KEY (id, n),
  KEY by_n (n),
  FOREIGN KEY (p) REFERENCES p (id)
);
