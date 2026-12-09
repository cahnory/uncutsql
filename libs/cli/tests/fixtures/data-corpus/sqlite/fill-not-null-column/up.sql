BEGIN;
ALTER TABLE posts ADD COLUMN slug text;
UPDATE posts SET slug = CAST(lower(replace(title, ' ', '-')) AS text);
CREATE TABLE posts_new (id integer NOT NULL PRIMARY KEY, title text NOT NULL, slug text NOT NULL);
INSERT INTO posts_new (id, title, slug) SELECT id, title, slug FROM posts;
DROP TABLE posts;
ALTER TABLE posts_new RENAME TO posts;
COMMIT;
