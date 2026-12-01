CREATE SCHEMA sales;

CREATE TABLE customers (
  id INTEGER PRIMARY KEY,
  "Name" VARCHAR NOT NULL,
  region VARCHAR,
  tags VARCHAR[],
  address STRUCT(city VARCHAR, zip VARCHAR)
);

CREATE TABLE sales.orders (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER,
  total DECIMAL(10,2),
  placed DATE
);

CREATE TABLE sales.returns (order_id INTEGER, reason VARCHAR);

-- Result columns: references, aliases in any case, unaliased expressions, stars.
CREATE VIEW customer_names AS
  SELECT id, "Name", upper("Name") AS "Upper Name", id + 1, address.city, tags[1] AS first_tag
  FROM customers;

CREATE VIEW all_customers AS SELECT DISTINCT c.* FROM main.customers AS c;

-- A view in a schema: an unqualified table is looked up there, then in main.
CREATE VIEW sales.recent (order_id, "Customer") AS
  SELECT o.id, c."Name", o.total
  FROM orders o
  JOIN customers AS c ON c.id = o.customer_id
  LEFT OUTER JOIN returns AS r ON r.order_id = o.id
  WHERE o.placed >= DATE '2026-01-01' AND r.reason IS NULL
  ORDER BY o.placed DESC NULLS LAST, o.id
  LIMIT 100 OFFSET 10;

CREATE VIEW sales.totals AS
  SELECT customer_id, count(*) AS n, sum(total) AS amount, count(DISTINCT placed) AS days
  FROM sales.orders
  GROUP BY customer_id
  HAVING sum(total) > 0;

-- Joins of every kind, and a view reading views.
CREATE VIEW sales.joined AS
  SELECT t.customer_id, n.id
  FROM sales.totals AS t
  RIGHT JOIN customer_names AS n ON n.id = t.customer_id
  FULL OUTER JOIN sales.recent AS r ON r.order_id = n.id
  CROSS JOIN all_customers;

CREATE VIEW sales.returned AS
  SELECT * FROM returns JOIN recent USING (order_id) INNER JOIN sales.orders ON orders.id = order_id;

-- Set operators: INTERSECT binds tighter.
CREATE VIEW regions AS
  SELECT region FROM customers
  UNION SELECT reason FROM sales.returns INTERSECT ALL SELECT region FROM customers
  EXCEPT ALL SELECT 'none' AS region FROM customers
  ORDER BY region;

CREATE VIEW nested AS
  SELECT [id, 2] AS ids, {'k': "Name", 'n': id} AS pair, MAP {'a': id} AS m,
    CASE WHEN region IS NULL THEN 'unknown' ELSE region END AS region_label,
    CAST(id AS VARCHAR) AS id_text, id::BIGINT AS id_big
  FROM customers
  WHERE region IN ('north', 'south') OR "Name" LIKE 'A%';
