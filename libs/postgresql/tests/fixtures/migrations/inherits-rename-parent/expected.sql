BEGIN;
ALTER TABLE public.parent RENAME TO base;
ALTER TABLE public.base RENAME CONSTRAINT parent_pkey TO base_pkey;
ALTER TABLE public.base RENAME CONSTRAINT parent_id_not_null TO base_id_not_null;
ALTER TABLE public.base RENAME CONSTRAINT parent_name_not_null TO base_name_not_null;
COMMIT;
