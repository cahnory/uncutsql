CREATE TABLE orders (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES accounts (id),
  reviewer_id INTEGER REFERENCES accounts (id),
  total DECIMAL(12, 2) NOT NULL,
  placed_on DATE NOT NULL DEFAULT CURRENT_DATE,
  quantities MAP(VARCHAR, INTEGER) NOT NULL DEFAULT MAP {},
  location DOUBLE[2],
  note VARCHAR
);

CREATE VIEW order_totals AS SELECT customer_id, total FROM orders;
