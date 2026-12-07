BEGIN;
UPDATE tickets SET status = 'new' WHERE status = 'open';
UPDATE tickets SET status = 'done' WHERE status = 'closed';
COMMIT;
