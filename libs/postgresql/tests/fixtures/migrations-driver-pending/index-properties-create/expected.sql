BEGIN;
CREATE INDEX doc_n ON public.doc (n) WITH (deduplicate_items = 'off', fillfactor = '70');
CREATE INDEX doc_tags ON public.doc USING gin (tags) WITH (fastupdate = 'off', gin_pending_list_limit = '128');
CREATE INDEX doc_span ON public.doc USING gist (span) WITH (buffering = 'auto');
CREATE INDEX doc_brin ON public.doc USING brin (n int4_minmax_multi_ops(values_per_range = '16')) WITH (pages_per_range = '8');
COMMIT;
