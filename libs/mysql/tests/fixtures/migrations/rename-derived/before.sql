CREATE TABLE p (id INT PRIMARY KEY);
CREATE TABLE orders (
  a INT CHECK (a > 0),
  p_id INT,
  CONSTRAINT orders_chk_x CHECK (a < 100),
  CONSTRAINT orders_chk_keep CHECK (a <> 50),
  FOREIGN KEY (p_id) REFERENCES p (id)
);
