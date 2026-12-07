BEGIN;
DELETE FROM sessions WHERE expires_at < '2026-01-01';
DELETE FROM sessions WHERE account_id NOT IN (SELECT id FROM accounts);
DELETE FROM sessions WHERE token IS NULL;
UPDATE api_keys SET revoked = 1 WHERE account_id IN (SELECT id FROM accounts WHERE deleted_at IS NOT NULL);
UPDATE api_keys SET revoked = 0 WHERE revoked IS NULL;
CREATE UNIQUE INDEX sessions_token ON sessions (token);
COMMIT;
