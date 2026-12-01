BEGIN;
DROP INDEX public.doc_code;
DROP INDEX public.doc_body;
CREATE INDEX doc_code ON public.doc (code text_pattern_ops);
CREATE INDEX doc_body ON public.doc USING gin (body);
COMMIT;
