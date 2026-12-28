BEGIN;
CREATE TABLE public.items (
  id INTEGER CONSTRAINT items_pkey PRIMARY KEY CONSTRAINT items_id_not_null NOT NULL,
  price INTEGER CONSTRAINT items_price_not_null NOT NULL
);
CREATE FUNCTION public.item_total() RETURNS BIGINT LANGUAGE sql RETURN (SELECT sum(price) FROM public.items);
CREATE FUNCTION public.item_total_twice() RETURNS BIGINT LANGUAGE sql RETURN public.item_total() * 2;
COMMIT;
