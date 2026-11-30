-- The parser recognizes SET DEFAULT; InnoDB rejects the table definition.
CREATE TABLE p (id INT PRIMARY KEY);
CREATE TABLE c (
  p_id INT DEFAULT 0,
  FOREIGN KEY (p_id) REFERENCES p (id) ON DELETE SET DEFAULT
);
