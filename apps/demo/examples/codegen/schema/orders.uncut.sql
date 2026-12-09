CREATE TABLE orders (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES accounts(id),
  reviewer_id INTEGER REFERENCES accounts(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  note VARCHAR(200)
);

CREATE VIEW order_counts AS
SELECT customer_id, count(*) AS total FROM orders GROUP BY customer_id;
