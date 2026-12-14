-- WARNING: Dropping table public.parent removes all its data.
BEGIN;
ALTER TABLE public.child NO INHERIT public.parent;
DROP TABLE public.parent;
ALTER TABLE public.child RENAME CONSTRAINT parent_id_not_null TO child_id_not_null;
ALTER TABLE public.child RENAME CONSTRAINT parent_name_not_null TO child_name_not_null;
COMMIT;
