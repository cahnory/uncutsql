DECLARE EXTERNAL EXTENSION btree_gist SCHEMA extensions;
DECLARE EXTERNAL EXTENSION pg_trgm SCHEMA extensions;
CREATE TABLE posts (id integer PRIMARY KEY, title text NOT NULL);
CREATE INDEX posts_title_trgm ON posts USING gin (title extensions.gin_trgm_ops);
CREATE INDEX posts_id ON posts USING gist (id);
