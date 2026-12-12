CREATE TABLE doc (id integer PRIMARY KEY, n integer, body text, tags text[], span int4range);
CREATE INDEX doc_n ON doc (n) WITH (deduplicate_items = off, fillfactor = 70);
CREATE INDEX doc_tags ON doc USING gin (tags) WITH (fastupdate = off, gin_pending_list_limit = 128);
CREATE INDEX doc_span ON doc USING gist (span) WITH (buffering = auto) TABLESPACE pg_default;
CREATE INDEX doc_brin ON doc USING brin (n int4_minmax_multi_ops(values_per_range = 16)) WITH (pages_per_range = 8);
