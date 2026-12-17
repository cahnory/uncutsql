CREATE TABLE film (id integer PRIMARY KEY, category text NOT NULL, rate numeric(4, 2));
CREATE MATERIALIZED VIEW by_category WITH (fillfactor = 80, autovacuum_enabled = false) AS
  SELECT category, count(*) AS total FROM film GROUP BY category;
CREATE INDEX by_category_total ON by_category (total);
CREATE INDEX by_category_name ON by_category (category);
ALTER MATERIALIZED VIEW by_category CLUSTER ON by_category_name;
ALTER MATERIALIZED VIEW by_category ALTER COLUMN category SET STATISTICS 300;
ALTER MATERIALIZED VIEW by_category ALTER COLUMN category SET STORAGE MAIN;
ALTER MATERIALIZED VIEW by_category ALTER COLUMN total SET (n_distinct = 20);
