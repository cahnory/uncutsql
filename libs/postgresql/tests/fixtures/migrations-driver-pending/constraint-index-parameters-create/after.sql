CREATE TABLE doc (id integer PRIMARY KEY WITH (fillfactor = 70), a integer, b integer, c text, d integer);
ALTER TABLE doc ADD CONSTRAINT doc_a_key UNIQUE (a) INCLUDE (c) WITH (deduplicate_items = off, fillfactor = 80) USING INDEX TABLESPACE pg_default;
ALTER TABLE doc ADD UNIQUE NULLS NOT DISTINCT (b, d) INCLUDE (c, a) DEFERRABLE INITIALLY DEFERRED;
