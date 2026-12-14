BEGIN;
ALTER TABLE public.parent ADD COLUMN note TEXT;
ALTER TABLE public.parent ADD CONSTRAINT parent_name_filled CHECK (name <> '');
COMMIT;
