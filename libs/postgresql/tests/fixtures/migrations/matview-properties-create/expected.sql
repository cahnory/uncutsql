-- WARNING: Materialized view public.by_category is created: its contents are computed by its query inside the migration transaction
BEGIN;
CREATE MATERIALIZED VIEW public.by_category WITH (autovacuum_enabled = false, fillfactor = 70) AS SELECT category, count(*) AS total FROM public.film GROUP BY category;
CREATE INDEX by_category_total ON public.by_category (total);
ALTER MATERIALIZED VIEW public.by_category CLUSTER ON by_category_total, ALTER COLUMN category SET STORAGE MAIN, ALTER COLUMN category SET STATISTICS 200, ALTER COLUMN total SET (n_distinct = 10);
COMMIT;
