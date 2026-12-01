BEGIN;
DROP INDEX public.doc_code_hash;
DROP INDEX public.doc_at;
CREATE INDEX doc_code_hash ON public.doc USING spgist (code);
CREATE INDEX doc_at ON public.doc USING brin (at);
COMMIT;
