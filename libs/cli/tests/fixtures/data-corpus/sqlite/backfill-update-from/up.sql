BEGIN;
ALTER TABLE invoices ADD COLUMN billing_country text;
UPDATE invoices SET billing_country = CAST(c.country AS text) FROM customers AS c WHERE c.id = invoices.customer_id;
COMMIT;
