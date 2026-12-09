BEGIN;
ALTER TABLE invoices ADD COLUMN billing_country text;
UPDATE invoices AS i SET billing_country = c.country FROM customers AS c WHERE c.id = i.customer_id;
COMMIT;
