BEGIN;
WITH closed AS (SELECT id FROM accounts WHERE status = 'closed')
UPDATE tokens SET kind = 'revoked' WHERE account_id IN closed;
WITH closed AS (SELECT id FROM accounts WHERE status = 'closed')
DELETE FROM tokens WHERE account_id IN (SELECT id FROM closed);
COMMIT;
