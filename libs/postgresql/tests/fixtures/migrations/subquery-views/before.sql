CREATE TABLE customer (id integer PRIMARY KEY, name text);
CREATE TABLE orders (id integer PRIMARY KEY, customer_id integer, total numeric(10, 2));
CREATE TABLE banned (customer_id integer);
CREATE VIEW buyers AS
  SELECT id, name FROM customer c
  WHERE EXISTS (SELECT 1 FROM orders o WHERE o.customer_id = c.id)
    AND id NOT IN (SELECT customer_id FROM banned WHERE customer_id IS NOT NULL);
CREATE VIEW counts AS SELECT (SELECT count(*) FROM buyers) AS buyers;
