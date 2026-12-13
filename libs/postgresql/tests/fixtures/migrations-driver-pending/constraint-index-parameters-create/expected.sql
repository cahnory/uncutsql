-- WARNING: Setting NOT NULL on public.doc.id fails if a row holds NULL.
BEGIN;
ALTER TABLE public.doc ALTER COLUMN id SET NOT NULL;
ALTER TABLE public.doc ADD CONSTRAINT doc_a_key UNIQUE (a) INCLUDE (c) WITH (deduplicate_items = 'off', fillfactor = '80');
ALTER TABLE public.doc ADD CONSTRAINT doc_b_d_c_a_key UNIQUE NULLS NOT DISTINCT (b, d) INCLUDE (c, a) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE public.doc ADD CONSTRAINT doc_pkey PRIMARY KEY (id) WITH (fillfactor = '70');
COMMIT;
