-- Extension operator classes and the default classes of declared extensions (ADR 0026 Decision 3).
CREATE EXTENSION btree_gin;
CREATE EXTENSION btree_gist;
CREATE EXTENSION pg_trgm;
CREATE TABLE posts (
  id integer PRIMARY KEY,
  title text NOT NULL,
  slug character varying(80),
  created timestamp NOT NULL
);
CREATE INDEX posts_title_trgm ON posts USING gin (title gin_trgm_ops);
CREATE INDEX posts_slug_trgm ON posts USING gin (slug public.gin_trgm_ops);
CREATE INDEX posts_title_gist ON posts USING gist (title gist_trgm_ops);
CREATE INDEX posts_id_during ON posts USING gist (id, created);
CREATE INDEX posts_slug_gist ON posts USING gist (slug gist_text_ops);
CREATE INDEX posts_id_title ON posts USING gin (id int4_ops, title gin_trgm_ops);
CREATE INDEX posts_lower_title ON posts USING gist ((lower(title)) gist_text_ops);
