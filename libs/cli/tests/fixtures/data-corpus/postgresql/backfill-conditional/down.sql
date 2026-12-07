-- uncutsql-decisions: {"decisions":[{"column":"status","id":"[\"[null,\\\"public\\\",\\\"orders\\\"]\",\"status\"]","resolution":{"action":"drop"},"table":{"name":"orders","schema":"public"}}],"version":1}
BEGIN;
ALTER TABLE orders DROP COLUMN status;
COMMIT;
