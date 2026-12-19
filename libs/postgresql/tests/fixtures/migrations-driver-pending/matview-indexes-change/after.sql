CREATE TABLE film (id integer PRIMARY KEY, category text NOT NULL, rate numeric(4, 2));
CREATE MATERIALIZED VIEW by_category AS
  SELECT category, count(*) AS total FROM film GROUP BY category;
CREATE UNIQUE INDEX by_category_name ON by_category (category);
CREATE INDEX by_category_total ON by_category (total) WITH (fillfactor = 90);
CREATE INDEX by_category_both ON by_category (category, total);
COMMENT ON INDEX by_category_both IS 'New';
