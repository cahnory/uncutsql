BEGIN;
ALTER TABLE public.child NO INHERIT public.parent;
ALTER TABLE public.child ADD COLUMN note TEXT;
COMMIT;
