CREATE TABLE film (id integer PRIMARY KEY, category text NOT NULL, rate numeric(4, 2));
CREATE MATERIALIZED VIEW by_category AS
  SELECT category, count(*) AS total FROM film GROUP BY category;
