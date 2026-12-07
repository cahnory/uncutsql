-- uncutsql-decisions: {"decisions":[{"column":"billing_country","id":"[\"[null,\\\"public\\\",\\\"invoices\\\"]\",\"billing_country\"]","resolution":{"action":"drop"},"table":{"name":"invoices","schema":"public"}}],"version":1}
BEGIN;
ALTER TABLE invoices DROP COLUMN billing_country;
COMMIT;
