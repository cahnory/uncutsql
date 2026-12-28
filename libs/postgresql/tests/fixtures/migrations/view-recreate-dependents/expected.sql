BEGIN;
DROP VIEW public.expensive;
DROP VIEW public.priced;
CREATE VIEW public.priced WITH (security_barrier = true) AS SELECT price, id FROM public.item WHERE price >= 0 WITH LOCAL CHECK OPTION;
ALTER VIEW public.priced ALTER price SET DEFAULT 1;
CREATE VIEW public.expensive AS SELECT id FROM public.priced WHERE price > 100;
COMMENT ON VIEW public.priced IS 'Items with a price';
COMMIT;
