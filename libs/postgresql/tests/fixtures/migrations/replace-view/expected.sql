BEGIN;
DROP VIEW public.expensive;
DROP VIEW public.priced;
DROP VIEW public.retired;
CREATE VIEW public.priced AS SELECT id, price, name FROM public.item WHERE price >= 0;
CREATE VIEW public.expensive AS SELECT id FROM public.priced WHERE price > 100;
CREATE VIEW public.cheap AS SELECT id FROM public.priced WHERE price < 10;
COMMIT;
