BEGIN;
ALTER TABLE public.item RENAME TO product;
ALTER TABLE public.product RENAME COLUMN tag TO mark;
ALTER SEQUENCE public.item_id_seq RENAME TO product_id_seq;
ALTER SEQUENCE public.item_tag_seq RENAME TO product_mark_seq;
ALTER TABLE public.product RENAME CONSTRAINT item_id_not_null TO product_id_not_null;
ALTER TABLE public.product RENAME CONSTRAINT item_tag_not_null TO product_mark_not_null;
ALTER TABLE public.product RENAME CONSTRAINT item_label_not_null TO product_label_not_null;
COMMIT;
