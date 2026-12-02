-- Parenthesized joins and compound operands, as pg_dump writes them from pg_get_viewdef: left
-- nesting and operands without clauses lose their parentheses, right nesting and operands with
-- their own ORDER BY or LIMIT keep them.
CREATE SCHEMA shop;
CREATE TABLE shop.customers (id integer PRIMARY KEY, name text NOT NULL, country text);
CREATE TABLE shop.orders (id integer PRIMARY KEY, customer_id integer, total numeric(10, 2));
CREATE TABLE suppliers (id integer, name text, country text);
CREATE VIEW shop.order_lines AS
  SELECT o.id, c.name, s.name AS supplier
  FROM ((shop.orders o
    JOIN shop.customers c ON ((o.customer_id = c.id)))
    LEFT JOIN suppliers s ON ((s.country = c.country)));
CREATE VIEW nested AS
  SELECT o.id
  FROM shop.orders o
  LEFT JOIN (shop.customers c CROSS JOIN suppliers s) ON o.customer_id = c.id;
CREATE VIEW names AS
  (SELECT name FROM shop.customers)
  UNION
  ( SELECT name FROM suppliers ORDER BY name LIMIT 1);
CREATE VIEW grouped AS
  SELECT country FROM shop.customers
  EXCEPT ALL (SELECT country FROM suppliers UNION SELECT 'nowhere')
  ORDER BY 1;
CREATE VIEW first_names AS (SELECT name FROM suppliers ORDER BY name) LIMIT 3;
