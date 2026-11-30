-- Views across declared databases: an unqualified view reads the target database's tables, a
-- qualified one may read any declared database, and views read views declared before them.
CREATE DATABASE shop;

CREATE TABLE shop.customers (
  id INT NOT NULL PRIMARY KEY,
  name VARCHAR(40) NOT NULL,
  region CHAR(2)
);

CREATE TABLE orders (
  id INT NOT NULL PRIMARY KEY,
  customer_id INT NOT NULL,
  total DECIMAL(10, 2) NOT NULL,
  status ENUM('open', 'paid') NOT NULL
);

CREATE VIEW customer_totals (customer, orders, amount) AS
  select c.name, count(*) as n, sum(o.total) total
  from orders o
  inner join shop.customers as c on c.id = o.customer_id
  where o.status = 'paid'
  group by c.name
  having count(*) > 1
  order by n desc, c.name
  limit 5, 10;

CREATE VIEW shop.open_orders AS
  SELECT DISTINCT o.id, o.customer_id FROM orders AS o WHERE o.status = 'open';

CREATE VIEW shop.matched AS
  SELECT id, name FROM shop.customers JOIN shop.open_orders USING (id);

CREATE VIEW shop.customer_ids AS
  SELECT customer_id AS id FROM shop.open_orders
  INTERSECT SELECT id FROM shop.customers
  EXCEPT ALL SELECT o.customer_id FROM orders o CROSS JOIN shop.customers c
  UNION DISTINCT SELECT 0 AS id
  LIMIT 100;

CREATE VIEW everything AS
  SELECT o.*, c.region FROM orders AS o RIGHT OUTER JOIN shop.customers c ON c.id = o.customer_id;
