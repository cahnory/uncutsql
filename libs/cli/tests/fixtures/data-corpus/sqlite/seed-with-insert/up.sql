BEGIN;
WITH added (key, value) AS (VALUES ('theme', 'dark'), ('page_size', 50))
INSERT INTO settings (key, value) SELECT key, value FROM added;
COMMIT;
