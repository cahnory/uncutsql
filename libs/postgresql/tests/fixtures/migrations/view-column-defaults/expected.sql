BEGIN;
ALTER VIEW public.names ALTER id SET DEFAULT 0;
ALTER VIEW public.names ALTER name SET DEFAULT 'anonymous';
ALTER VIEW public.names ALTER price DROP DEFAULT;
CREATE VIEW public.fresh AS SELECT id, price FROM public.item;
ALTER VIEW public.fresh ALTER price SET DEFAULT 10;
COMMIT;
