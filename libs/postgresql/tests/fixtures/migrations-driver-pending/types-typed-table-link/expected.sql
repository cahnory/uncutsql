BEGIN;
ALTER TABLE public.typed NOT OF;
ALTER TABLE public.moved NOT OF;
ALTER TABLE public.plain OF public.pt;
ALTER TABLE public.moved OF public.pt2;
COMMIT;
