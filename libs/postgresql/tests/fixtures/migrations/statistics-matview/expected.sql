-- WARNING: Materialized view public.m is recreated: its contents are recomputed by the new query inside the migration transaction
BEGIN;
DROP MATERIALIZED VIEW public.m;
CREATE MATERIALIZED VIEW public.m AS SELECT a, b FROM public.t WHERE a > 0;
CREATE STATISTICS public.s ON a, b FROM public.m;
ALTER STATISTICS public.s SET STATISTICS 12;
COMMIT;
