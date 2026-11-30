CREATE TABLE p (id INT PRIMARY KEY, code INT NOT NULL, UNIQUE KEY code (code));
CREATE TABLE c (
  id INT PRIMARY KEY,
  p_id INT,
  p_code INT,
  q_id INT,
  CONSTRAINT by_id FOREIGN KEY (p_id) REFERENCES p (id),
  CONSTRAINT by_code FOREIGN KEY (p_code) REFERENCES p (code),
  CONSTRAINT dropped FOREIGN KEY (q_id) REFERENCES p (id)
);
