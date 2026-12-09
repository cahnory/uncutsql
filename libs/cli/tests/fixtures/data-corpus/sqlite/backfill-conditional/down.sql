-- uncutsql-decisions: {"decisions":[{"column":"status","id":"[\"[\\\"main\\\",null,\\\"orders\\\"]\",\"status\"]","resolution":{"action":"drop"},"table":{"catalog":"main","name":"orders"}}],"version":1}
BEGIN;
CREATE TABLE orders_new (id integer NOT NULL PRIMARY KEY, paid_at text, shipped_at text, cancelled_at text);
INSERT INTO orders_new (id, paid_at, shipped_at, cancelled_at) SELECT id, paid_at, shipped_at, cancelled_at FROM orders;
DROP TABLE orders;
ALTER TABLE orders_new RENAME TO orders;
COMMIT;
