-- WARNING: Dropping table public.c removes all its data.
BEGIN;
ALTER TABLE public.c NO INHERIT public.ft;
DROP FOREIGN TABLE public.ft;
DROP TABLE public.c;
COMMIT;
