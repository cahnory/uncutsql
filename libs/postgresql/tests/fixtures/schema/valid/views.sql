-- Views over tables in public and in a declared schema: column lists, joins, grouping, compound
-- queries, ORDER BY, LIMIT and OFFSET.
CREATE SCHEMA shop;
CREATE TABLE shop.customers (id integer PRIMARY KEY, name text NOT NULL, country text);
CREATE TABLE shop.orders (
  id integer PRIMARY KEY,
  customer_id integer REFERENCES shop.customers,
  total numeric(10, 2),
  placed date
);
CREATE TABLE suppliers (id integer, name text, country text);
CREATE VIEW names AS SELECT name FROM suppliers;
CREATE VIEW shop.customer_totals (customer, orders, spent) AS
  SELECT c.name, count(o.id), sum(o.total)
  FROM shop.customers AS c LEFT OUTER JOIN shop.orders o ON o.customer_id = c.id
  WHERE c.country IS NOT NULL
  GROUP BY c.name
  HAVING count(o.id) > 0;
CREATE VIEW public.countries AS
  SELECT country FROM shop.customers
  UNION SELECT country FROM suppliers
  EXCEPT ALL SELECT 'nowhere';
CREATE VIEW shop.recent AS
  SELECT DISTINCT * FROM shop.orders
  WHERE placed > DATE '2020-01-01'
  ORDER BY placed DESC NULLS LAST, id
  OFFSET 5 LIMIT 10;
create view "Supplier Orders" (supplier) as
  select s.name, o.*
  from shop.orders as o
  inner join shop.customers c using (id)
  cross join suppliers s;
CREATE VIEW top_names AS SELECT name AS label FROM names ORDER BY 1 LIMIT 3;
