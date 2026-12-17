BEGIN;
CREATE FUNCTION public.gs_support(INTERNAL) RETURNS INTERNAL LANGUAGE internal AS $$generate_series_int4_support$$;
ALTER FUNCTION public.gs(INTEGER, INTEGER) SUPPORT public.gs_support;
COMMIT;
