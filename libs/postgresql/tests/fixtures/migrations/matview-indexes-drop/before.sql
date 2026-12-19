CREATE TABLE film (id integer PRIMARY KEY, category text NOT NULL, rate numeric(4, 2));
CREATE MATERIALIZED VIEW by_category AS
  SELECT category, count(*) AS total FROM film GROUP BY category;
CREATE UNIQUE INDEX by_category_name ON by_category (category);
CREATE INDEX by_category_total ON by_category (total DESC) WHERE total > 1;
COMMENT ON INDEX by_category_name IS 'One row per category';
