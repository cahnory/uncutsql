-- Subqueries in view queries: scalar, EXISTS, ARRAY(…) and [NOT] IN, correlated or not, nested,
-- in the select list, WHERE, ON, HAVING and ORDER BY, as pg_dump writes them and as people do.
CREATE SCHEMA shop;
CREATE TABLE shop.customers (id integer PRIMARY KEY, name text NOT NULL, country text);
CREATE TABLE shop.orders (id integer PRIMARY KEY, customer_id integer, total numeric(10, 2));
CREATE TABLE banned (customer_id integer);
CREATE VIEW shop.customer_totals AS
  SELECT c.id,
    ( SELECT sum(o.total) AS sum
          FROM shop.orders o
          WHERE (o.customer_id = c.id)) AS total,
    ARRAY( SELECT o.id
          FROM shop.orders o
          WHERE (o.customer_id = c.id)
          ORDER BY o.id) AS order_ids
  FROM shop.customers c
  WHERE ((EXISTS ( SELECT 1
          FROM shop.orders o
          WHERE (o.customer_id = c.id))) AND (NOT (c.id IN ( SELECT banned.customer_id
          FROM banned))));
CREATE VIEW quiet AS
  SELECT name FROM shop.customers
  WHERE NOT EXISTS (SELECT 1 FROM shop.orders WHERE customer_id = customers.id)
    AND id NOT IN (SELECT customer_id FROM banned WHERE customer_id IS NOT NULL);
CREATE VIEW by_country AS
  SELECT country, count(*) AS customers
  FROM shop.customers c
  JOIN shop.orders o ON o.customer_id = c.id AND o.total > (SELECT avg(total) FROM shop.orders)
  GROUP BY country
  HAVING count(*) > (SELECT count(*) FROM banned)
  ORDER BY (SELECT 1), country;
CREATE VIEW nested AS
  SELECT id FROM shop.customers
  WHERE id IN (SELECT customer_id FROM shop.orders WHERE total > 0
    UNION SELECT customer_id FROM banned WHERE customer_id IN (SELECT id FROM shop.customers));
