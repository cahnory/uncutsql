BEGIN;
ALTER TABLE public.doc DROP CONSTRAINT doc_name;
ALTER TABLE public.doc ADD CONSTRAINT doc_name CHECK (name ~* '^a');
CREATE OR REPLACE VIEW public.tagged AS SELECT id FROM public.doc WHERE payload ? 'k';
COMMIT;
