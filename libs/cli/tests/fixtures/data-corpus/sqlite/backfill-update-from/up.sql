BEGIN;
ALTER TABLE invoices ADD COLUMN billing_country text;
UPDATE invoices SET billing_country = c.country FROM customers AS c WHERE c.id = invoices.customer_id;
COMMIT;
