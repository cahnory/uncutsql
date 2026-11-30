-- RENAME TABLE rewrites every orders_chk_ and orders_ibfk_ name: the derived names and
-- invoices_chk_x follow, and orders_chk_keep, which keeps its spelling, is recreated.
CREATE TABLE p (id INT PRIMARY KEY);
CREATE TABLE invoices (
  a INT CHECK (a > 0),
  p_id INT,
  CONSTRAINT invoices_chk_x CHECK (a < 100),
  CONSTRAINT orders_chk_keep CHECK (a <> 50),
  FOREIGN KEY (p_id) REFERENCES p (id)
);
