-- uncutsql-decisions: {"decisions":[{"column":"billing_country","id":"[\"[\\\"main\\\",null,\\\"invoices\\\"]\",\"billing_country\"]","resolution":{"action":"drop"},"table":{"catalog":"main","name":"invoices"}}],"version":1}
BEGIN;
CREATE TABLE invoices_new (id integer NOT NULL PRIMARY KEY, customer_id integer NOT NULL, total_cents integer NOT NULL);
INSERT INTO invoices_new (id, customer_id, total_cents) SELECT id, customer_id, total_cents FROM invoices;
DROP TABLE invoices;
ALTER TABLE invoices_new RENAME TO invoices;
COMMIT;
