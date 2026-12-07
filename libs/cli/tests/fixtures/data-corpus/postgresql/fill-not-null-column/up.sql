BEGIN;
ALTER TABLE posts ADD COLUMN slug text;
UPDATE posts SET slug = lower(replace(title, ' ', '-'));
ALTER TABLE posts ALTER COLUMN slug SET NOT NULL;
COMMIT;
