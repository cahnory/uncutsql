-- uncutsql-decisions: {"decisions":[{"column":"display_name","id":"[\"[null,\\\"public\\\",\\\"users\\\"]\",\"display_name\"]","resolution":{"action":"drop"},"table":{"name":"users","schema":"public"}}],"version":1}
BEGIN;
ALTER TABLE users DROP COLUMN display_name;
COMMIT;
