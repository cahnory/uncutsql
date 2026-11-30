-- by_id changes its action; by_code keeps its definition but loses the key it references, so it
-- is dropped and added around the key change; dropped goes with its supporting index; added is
-- covered by the primary key and needs no supporting index.
CREATE TABLE p (
  id INT PRIMARY KEY,
  code INT NOT NULL,
  UNIQUE KEY code (code, id),
  UNIQUE KEY code_only (code)
);
CREATE TABLE c (
  id INT PRIMARY KEY,
  p_id INT,
  p_code INT,
  q_id INT,
  CONSTRAINT by_id FOREIGN KEY (p_id) REFERENCES p (id) ON DELETE CASCADE,
  CONSTRAINT by_code FOREIGN KEY (p_code) REFERENCES p (code),
  CONSTRAINT added FOREIGN KEY (id) REFERENCES p (id)
);
