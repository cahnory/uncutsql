BEGIN;
CREATE OR REPLACE VIEW public.priced WITH (security_invoker = true) AS SELECT id, price, name FROM public.item WHERE price >= 0;
ALTER VIEW public.priced ALTER name SET DEFAULT 'unnamed';
COMMIT;
