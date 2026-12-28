-- WARNING: Materialized view public.by_category is recreated: its contents are recomputed by the new query inside the migration transaction
BEGIN;
DROP VIEW public.popular;
DROP MATERIALIZED VIEW public.by_category;
CREATE MATERIALIZED VIEW public.by_category WITH (fillfactor = 70) AS SELECT category, count(*) AS total, max(rate) AS best FROM public.film GROUP BY category;
CREATE INDEX by_category_total ON public.by_category (total);
ALTER MATERIALIZED VIEW public.by_category CLUSTER ON by_category_total, ALTER COLUMN category SET STATISTICS 200;
CREATE VIEW public.popular AS SELECT category FROM public.by_category WHERE total > 1;
COMMENT ON MATERIALIZED VIEW public.by_category IS 'Per category';
COMMENT ON INDEX public.by_category_total IS 'By total';
COMMIT;
