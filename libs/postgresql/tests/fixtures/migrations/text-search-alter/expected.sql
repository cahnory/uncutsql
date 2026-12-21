-- WARNING: Text search configuration public.moved is dropped and created, so its dependents are rebuilt: generated column public.docs.v, index public.docs_i; recomputing a stored generated column rewrites its table
BEGIN;
DROP VIEW public.vw;
DROP INDEX public.docs_i;
ALTER TABLE public.docs ALTER COLUMN v SET EXPRESSION AS (NULL::TSVECTOR);
DROP TEXT SEARCH CONFIGURATION public.moved;
CREATE TEXT SEARCH CONFIGURATION public.moved (PARSER = public.p2);
ALTER TEXT SEARCH CONFIGURATION public.moved ADD MAPPING FOR asciiword WITH pg_catalog.simple;
ALTER TEXT SEARCH DICTIONARY public.d (accept = 'true');
ALTER TEXT SEARCH DICTIONARY public.d OWNER TO pg_read_all_data;
ALTER TEXT SEARCH DICTIONARY public.snow (language = 'dutch');
ALTER TEXT SEARCH CONFIGURATION public.c DROP MAPPING FOR email;
ALTER TEXT SEARCH CONFIGURATION public.c ALTER MAPPING FOR asciiword WITH public.d, pg_catalog.simple;
ALTER TEXT SEARCH CONFIGURATION public.c ALTER MAPPING FOR word WITH public.snow;
ALTER TEXT SEARCH CONFIGURATION public.c ADD MAPPING FOR "int" WITH pg_catalog.simple;
ALTER TABLE public.docs ALTER COLUMN v SET EXPRESSION AS (to_tsvector('moved', txt));
CREATE INDEX docs_i ON public.docs USING gin (to_tsvector('moved', txt));
CREATE VIEW public.vw AS SELECT id, to_tsvector('moved', txt) AS q FROM public.docs;
COMMIT;
