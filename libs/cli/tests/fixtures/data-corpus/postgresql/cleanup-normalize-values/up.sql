BEGIN;
UPDATE contacts SET name = btrim(name);
UPDATE contacts SET email = lower(btrim(email)) WHERE email IS NOT NULL;
UPDATE contacts SET email = NULL WHERE email = '';
UPDATE contacts SET phone = replace(replace(phone, ' ', ''), '-', '') WHERE phone IS NOT NULL;
UPDATE contacts SET phone = NULL WHERE phone = '';
UPDATE contacts SET country = upper(country);
UPDATE contacts SET country = 'GB' WHERE country = 'UK';
COMMIT;
