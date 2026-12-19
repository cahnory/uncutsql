CREATE TABLE film (id integer PRIMARY KEY, category text NOT NULL, rate numeric(4, 2));
CREATE MATERIALIZED VIEW by_category WITH (fillfactor = 70) AS
  SELECT category, count(*) AS total, max(rate) AS best FROM film GROUP BY category;
CREATE INDEX by_category_total ON by_category (total);
ALTER MATERIALIZED VIEW by_category CLUSTER ON by_category_total;
ALTER MATERIALIZED VIEW by_category ALTER COLUMN category SET STATISTICS 200;
COMMENT ON MATERIALIZED VIEW by_category IS 'Per category';
COMMENT ON INDEX by_category_total IS 'By total';
CREATE VIEW popular AS SELECT category FROM by_category WHERE total > 1;
