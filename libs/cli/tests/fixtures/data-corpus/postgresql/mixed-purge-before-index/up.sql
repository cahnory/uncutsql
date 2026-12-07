BEGIN;
DELETE FROM sessions WHERE expires_at < '2026-01-01';
DELETE FROM sessions WHERE account_id NOT IN (SELECT id FROM accounts);
DELETE FROM sessions WHERE token IS NULL;
UPDATE api_keys AS k SET revoked = true FROM accounts AS a WHERE a.id = k.account_id AND a.deleted_at IS NOT NULL;
UPDATE api_keys SET revoked = false WHERE revoked IS NULL;
ALTER TABLE api_keys ALTER COLUMN revoked SET NOT NULL;
CREATE UNIQUE INDEX sessions_token ON sessions (token);
COMMIT;
