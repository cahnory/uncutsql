BEGIN;
DROP VIEW public.retired;
CREATE OR REPLACE VIEW public.priced AS SELECT id, price, name FROM public.item WHERE price >= 0;
CREATE VIEW public.cheap AS SELECT id FROM public.priced WHERE price < 10;
COMMIT;
