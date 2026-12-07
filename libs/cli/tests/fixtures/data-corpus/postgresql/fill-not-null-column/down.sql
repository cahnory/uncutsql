-- uncutsql-decisions: {"decisions":[{"column":"slug","resolution":{"action":"drop"},"table":{"name":"posts","schema":"public"}}],"version":1}
BEGIN;
ALTER TABLE posts DROP COLUMN slug;
COMMIT;
