CREATE TABLE kept (id INTEGER PRIMARY KEY);
CREATE TABLE gone (id INTEGER);
-- The guarded drop that `generate` writes.
BEGIN IMMEDIATE;
CREATE TABLE "temp"."__uncutsql_drop_guard" (violation INTEGER CONSTRAINT "drop_if_empty: ""main"".""gone"" contains data" CHECK (violation = 0));
INSERT OR ROLLBACK INTO "temp"."__uncutsql_drop_guard" SELECT 1 FROM "main"."gone" LIMIT 1;
DROP TABLE "temp"."__uncutsql_drop_guard";
DROP TABLE "main"."gone";
COMMIT;
