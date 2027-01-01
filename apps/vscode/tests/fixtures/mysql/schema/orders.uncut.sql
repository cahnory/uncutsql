CREATE TABLE orders (
  id int NOT NULL PRIMARY KEY,
  account_id int NOT NULL,
  total int NOT NULL,
  FOREIGN KEY (account_id) REFERENCES accounts (id)
);

CREATE INDEX orders_account ON orders (account_id);

CREATE VIEW order_totals AS SELECT total FROM orders;
