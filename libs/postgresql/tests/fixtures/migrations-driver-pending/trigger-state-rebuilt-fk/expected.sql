BEGIN;
ALTER TABLE public.child DROP CONSTRAINT child_parent_id_fkey;
ALTER TABLE public.parent ALTER COLUMN id TYPE BIGINT USING id::BIGINT;
ALTER TABLE public.child ALTER COLUMN parent_id TYPE BIGINT USING parent_id::BIGINT;
ALTER TABLE public.child ADD CONSTRAINT child_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES public.parent (id);
ALTER TABLE public.parent DISABLE TRIGGER ALL;
ALTER TABLE public.child DISABLE TRIGGER ALL;
COMMIT;
