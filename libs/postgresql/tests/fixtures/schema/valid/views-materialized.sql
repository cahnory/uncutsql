-- Materialized views (ADR 0019 Decision 6): IF NOT EXISTS, column lists, WITH [NO] DATA, and
-- views of either kind reading the other.
CREATE SCHEMA reports;
CREATE TABLE film (id integer PRIMARY KEY, category text NOT NULL, rate numeric(4, 2));
CREATE MATERIALIZED VIEW reports.film_by_category AS
  SELECT category, count(*) AS total FROM film GROUP BY category
  WITH NO DATA;
CREATE MATERIALIZED VIEW IF NOT EXISTS reports.rates (category, average) AS
  SELECT category, avg(rate) FROM film GROUP BY category
  WITH DATA;
create materialized view cheap as select id from film where rate < 1;
CREATE VIEW reports.top AS SELECT category FROM reports.film_by_category WHERE total > 10;
CREATE MATERIALIZED VIEW reports.top_rates AS
  SELECT r.category FROM reports.rates AS r JOIN cheap ON cheap.id > 0 WHERE r.average > 2;
