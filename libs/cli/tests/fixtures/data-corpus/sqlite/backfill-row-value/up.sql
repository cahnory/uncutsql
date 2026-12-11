BEGIN;
UPDATE contacts SET (email, phone) = (lower(email), trim(phone));
COMMIT;
