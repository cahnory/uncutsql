-- uncutsql-decisions: {"decisions":[{"column":"slug","id":"[\"[null,\\\"public\\\",\\\"posts\\\"]\",\"slug\"]","resolution":{"action":"drop"},"table":{"name":"posts","schema":"public"}}],"version":1}
BEGIN;
ALTER TABLE posts DROP COLUMN slug;
COMMIT;
