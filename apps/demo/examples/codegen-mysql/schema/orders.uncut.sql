CREATE TABLE orders (
  id int UNSIGNED NOT NULL AUTO_INCREMENT,
  customer_id int UNSIGNED NOT NULL,
  reviewer_id int UNSIGNED,
  total decimal(12, 2) NOT NULL,
  score double NOT NULL DEFAULT 0,
  code varchar(0) NOT NULL DEFAULT '',
  placed_on date NOT NULL DEFAULT (CURRENT_DATE),
  note text,
  PRIMARY KEY (id),
  CONSTRAINT orders_customer FOREIGN KEY (customer_id) REFERENCES accounts (id),
  FOREIGN KEY (reviewer_id) REFERENCES accounts (id)
);

CREATE VIEW order_totals AS SELECT customer_id, total FROM orders;
