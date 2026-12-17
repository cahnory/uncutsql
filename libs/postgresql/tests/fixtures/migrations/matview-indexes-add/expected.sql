BEGIN;
CREATE UNIQUE INDEX by_category_name ON public.by_category (category);
CREATE INDEX by_category_total ON public.by_category (total DESC) WHERE total > 1;
COMMENT ON INDEX public.by_category_name IS 'One row per category';
COMMIT;
