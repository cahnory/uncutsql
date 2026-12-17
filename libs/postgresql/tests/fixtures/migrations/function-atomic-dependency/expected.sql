BEGIN;
CREATE FUNCTION public.helper(INTEGER) RETURNS INTEGER LANGUAGE sql IMMUTABLE RETURN $1 * 2;
CREATE TABLE public.sale (
  id INTEGER,
  item_id INTEGER
);
ALTER TABLE public.sale ADD CONSTRAINT sale_item_id_fkey FOREIGN KEY (item_id) REFERENCES public.item (id);
CREATE FUNCTION public.total() RETURNS BIGINT LANGUAGE sql BEGIN ATOMIC SELECT COALESCE(sum(public.helper(price)), 0) FROM public.item JOIN public.sale ON sale.item_id = item.id; END;
CREATE PROCEDURE public.sell(i INTEGER) LANGUAGE sql BEGIN ATOMIC INSERT INTO public.sale (item_id) VALUES (i); END;
COMMIT;
