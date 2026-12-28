BEGIN;
DROP INDEX public.by_category_name;
CREATE UNIQUE INDEX by_category_name ON public.by_category (category);
ALTER INDEX public.by_category_total SET (fillfactor = 90);
COMMENT ON INDEX public.by_category_both IS 'New';
COMMIT;
