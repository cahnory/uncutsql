BEGIN;
DELETE FROM plans WHERE code = 'team';
UPDATE plans SET price_cents = 1200 WHERE code = 'pro';
COMMIT;
