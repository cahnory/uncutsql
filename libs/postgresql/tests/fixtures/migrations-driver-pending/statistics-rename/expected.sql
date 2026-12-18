BEGIN;
ALTER TABLE public.person RENAME TO people;
ALTER TABLE public.people RENAME COLUMN first TO given;
ALTER TABLE public.people RENAME COLUMN last TO family;
ALTER TABLE public.people RENAME CONSTRAINT person_pkey TO people_pkey;
ALTER TABLE public.people RENAME CONSTRAINT person_id_not_null TO people_id_not_null;
COMMIT;
