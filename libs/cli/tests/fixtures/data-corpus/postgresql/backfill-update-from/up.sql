BEGIN;
ALTER TABLE invoices ADD COLUMN billing_country text;
UPDATE invoices AS i SET billing_country = CAST(c.country AS text) FROM customers AS c WHERE c.id = i.customer_id;
COMMIT;
