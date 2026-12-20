-- WARNING: Dropping table public.docs removes all its data.
BEGIN;
DROP TABLE public.docs;
DROP TEXT SEARCH CONFIGURATION public.c;
DROP TEXT SEARCH DICTIONARY public.d;
DROP TEXT SEARCH TEMPLATE public.t;
DROP TEXT SEARCH PARSER public.p;
COMMIT;
