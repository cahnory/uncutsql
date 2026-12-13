BEGIN;
ALTER TABLE public.child ADD COLUMN note TEXT;
ALTER TABLE public.child INHERIT public.parent;
COMMIT;
