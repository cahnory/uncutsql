BEGIN;
DROP VIEW public.counts;
DROP VIEW public.buyers;
ALTER TABLE public.banned ALTER COLUMN customer_id TYPE BIGINT USING customer_id::BIGINT;
CREATE VIEW public.buyers AS SELECT id, name FROM public.customer AS c WHERE EXISTS (SELECT 1 FROM public.orders AS o WHERE o.customer_id = c.id) AND id NOT IN (SELECT customer_id FROM public.banned WHERE customer_id IS NOT NULL);
CREATE VIEW public.counts AS SELECT (SELECT count(*) FROM public.buyers) AS buyers;
COMMIT;
