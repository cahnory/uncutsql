BEGIN;
UPDATE sessions SET state = 'expired' WHERE expires_at < 1000 RETURNING id, state;
DELETE FROM sessions WHERE state = 'revoked' RETURNING *;
COMMIT;
