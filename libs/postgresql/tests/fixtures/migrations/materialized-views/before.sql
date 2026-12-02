CREATE TABLE film (id integer PRIMARY KEY, category text NOT NULL, rate numeric(4, 2));
CREATE MATERIALIZED VIEW by_category AS
  SELECT category, count(*) AS total FROM film GROUP BY category
  WITH NO DATA;
CREATE VIEW popular AS SELECT category FROM by_category WHERE total > 1;
CREATE MATERIALIZED VIEW retired AS SELECT id FROM film WHERE rate IS NULL;
CREATE VIEW cheap AS SELECT id FROM film WHERE rate < 1;
