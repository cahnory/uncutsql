BEGIN;
ALTER TABLE invoices DROP COLUMN billing_country;
COMMIT;
