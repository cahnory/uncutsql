-- WARNING: Dropping table ["main","users"] removes all its data.
BEGIN IMMEDIATE;
CREATE TABLE "temp"."__uncutsql_drop_guard" (violation INTEGER CONSTRAINT "drop_if_empty: ""main"".""users"" contains data" CHECK (violation = 0));
INSERT OR ROLLBACK INTO "temp"."__uncutsql_drop_guard" SELECT 1 FROM "main"."users" LIMIT 1;
DROP TABLE "temp"."__uncutsql_drop_guard";
DROP TABLE "main"."users";
COMMIT;