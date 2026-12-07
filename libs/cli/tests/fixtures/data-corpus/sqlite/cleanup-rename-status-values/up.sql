BEGIN;
UPDATE tickets SET status = 'open' WHERE status = 'new';
UPDATE tickets SET status = 'closed' WHERE status = 'done';
COMMIT;
