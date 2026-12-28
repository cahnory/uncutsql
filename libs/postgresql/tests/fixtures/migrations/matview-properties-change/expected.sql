BEGIN;
ALTER MATERIALIZED VIEW public.by_category SET (autovacuum_enabled = false, fillfactor = 80);
ALTER MATERIALIZED VIEW public.by_category ALTER COLUMN category SET STORAGE MAIN;
ALTER MATERIALIZED VIEW public.by_category ALTER COLUMN category SET STATISTICS 300;
ALTER MATERIALIZED VIEW public.by_category ALTER COLUMN total SET (n_distinct = 20);
ALTER MATERIALIZED VIEW public.by_category CLUSTER ON by_category_name;
COMMIT;
