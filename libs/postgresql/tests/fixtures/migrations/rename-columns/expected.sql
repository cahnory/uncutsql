-- WARNING: Setting NOT NULL on public.person.age fails if a row holds NULL.
BEGIN;
DROP VIEW public.adults;
ALTER TABLE public.person RENAME COLUMN first TO given;
ALTER TABLE public.person RENAME COLUMN last TO family;
ALTER TABLE public.person RENAME CONSTRAINT person_first_check TO person_given_check;
ALTER TABLE public.person RENAME CONSTRAINT person_first_last_key TO person_given_family_key;
ALTER TABLE public.person RENAME CONSTRAINT person_first_not_null TO person_given_not_null;
ALTER TABLE public.person ALTER COLUMN family TYPE TEXT COLLATE "POSIX";
ALTER TABLE public.person ALTER COLUMN age SET NOT NULL;
ALTER TABLE public.person ALTER COLUMN age SET DEFAULT 0;
CREATE VIEW public.adults AS SELECT given FROM public.person WHERE age >= 18;
COMMIT;
