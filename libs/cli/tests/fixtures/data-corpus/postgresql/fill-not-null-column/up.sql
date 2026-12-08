BEGIN;
ALTER TABLE posts ADD COLUMN slug text;
UPDATE posts SET slug = CAST(lower(replace(title, ' ', '-')) AS text);
ALTER TABLE posts ALTER COLUMN slug SET NOT NULL;
COMMIT;
