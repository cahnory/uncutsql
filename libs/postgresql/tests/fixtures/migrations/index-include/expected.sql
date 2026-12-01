BEGIN;
DROP INDEX public.item_qty;
ALTER TABLE public.item RENAME COLUMN price TO cost;
CREATE INDEX item_qty ON public.item (qty) INCLUDE (sku, cost);
COMMIT;
