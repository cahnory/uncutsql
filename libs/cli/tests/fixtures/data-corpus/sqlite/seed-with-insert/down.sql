BEGIN;
DELETE FROM settings WHERE key IN ('theme', 'page_size');
COMMIT;
