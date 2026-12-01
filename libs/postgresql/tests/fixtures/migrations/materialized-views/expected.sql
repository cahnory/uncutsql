-- WARNING: Materialized view public.by_category is recreated: its contents are recomputed by the new query inside the migration transaction
-- WARNING: Materialized view public.cheap is created: its contents are computed by its query inside the migration transaction
-- WARNING: Materialized view public.rates is created: its contents are computed by its query inside the migration transaction
BEGIN;
DROP VIEW public.popular;
DROP MATERIALIZED VIEW public.by_category;
DROP MATERIALIZED VIEW public.retired;
DROP VIEW public.cheap;
CREATE MATERIALIZED VIEW public.by_category AS SELECT category, count(*) AS total FROM public.film WHERE rate IS NOT NULL GROUP BY category;
CREATE VIEW public.popular AS SELECT category FROM public.by_category WHERE total > 1;
CREATE MATERIALIZED VIEW public.cheap AS SELECT id FROM public.film WHERE rate < 1;
CREATE MATERIALIZED VIEW public.rates AS SELECT avg(rate) AS average FROM public.film;
COMMIT;
