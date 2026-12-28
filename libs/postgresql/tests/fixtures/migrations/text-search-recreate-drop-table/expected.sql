-- WARNING: Dropping table public.docs removes all its data.
BEGIN;
DROP TABLE public.docs;
DROP TEXT SEARCH CONFIGURATION public.c;
CREATE TEXT SEARCH CONFIGURATION public.c (PARSER = public.p2);
ALTER TEXT SEARCH CONFIGURATION public.c ADD MAPPING FOR asciiword, word WITH public.d, pg_catalog.simple;
COMMIT;
