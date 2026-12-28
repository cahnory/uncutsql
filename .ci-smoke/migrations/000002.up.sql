-- uncutsql-chain v1 48b2db2a1becc4711a6787a83e2ec11cbd260e54e2ad2f3973f08bea0a66a64d e9399208c97c73ec6dc69d7b1226bb23bea82e3a20fba927312f23767106804c
-- uncutsql-decisions: {"after":{"tables":[{"identity":{"catalog":"main","name":"users"},"name":"users","columns":[{"constraints":[{"kind":"PrimaryKey","properties":{}}],"dataType":"INTEGER","key":"id","name":"id"},{"constraints":[{"kind":"NotNull","properties":{}}],"dataType":"TEXT","key":"email","name":"email"}],"constraints":[],"options":{}}]},"before":{"tables":[{"identity":{"catalog":"main","name":"users"},"name":"users","columns":[{"constraints":[{"kind":"PrimaryKey","properties":{}}],"dataType":"INTEGER","key":"id","name":"id"},{"constraints":[{"kind":"NotNull","properties":{}}],"dataType":"TEXT","key":"email","name":"email"},{"constraints":[],"dataType":"TEXT","key":"nickname","name":"nickname"}],"constraints":[],"options":{}}]},"decisions":[{"candidates":[],"column":"nickname","id":"[\"[\\\"main\\\",null,\\\"users\\\"]\",\"nickname\"]","question":"Drop column \"nickname\" in [\"main\",null,\"users\"]?","resolution":{"action":"drop"},"table":{"catalog":"main","name":"users"}}],"version":1}
-- WARNING: Rebuilding ["main","users"] removes column data: "nickname".
-- Rebuild: run outside a transaction; stop on error, roll back and restore foreign_keys=ON.
PRAGMA foreign_keys=OFF;
BEGIN;
CREATE TABLE "temp"."__uncutsql_migration_guard" (violations INTEGER CHECK (violations = 0));
INSERT OR ROLLBACK INTO "temp"."__uncutsql_migration_guard" SELECT count(*) FROM "main"."sqlite_schema" WHERE type = 'view' OR (tbl_name = 'users' COLLATE NOCASE AND (type = 'trigger' OR (type = 'index' AND sql IS NOT NULL)));
INSERT OR ROLLBACK INTO "temp"."__uncutsql_migration_guard" SELECT count(*) FROM temp.sqlite_schema WHERE type = 'view' OR (type = 'trigger' AND tbl_name = 'users' COLLATE NOCASE);
CREATE TABLE "main"."__uncutsql_rebuild" ("id" INTEGER PRIMARY KEY, "email" TEXT NOT NULL);
INSERT OR ROLLBACK INTO "main"."__uncutsql_rebuild" ("id", "email") SELECT "id", "email" FROM "main"."users";
DROP TABLE "main"."users";
ALTER TABLE "main"."__uncutsql_rebuild" RENAME TO "users";
INSERT OR ROLLBACK INTO "temp"."__uncutsql_migration_guard" SELECT count(*) FROM pragma_foreign_key_check(NULL, 'main');
DROP TABLE "temp"."__uncutsql_migration_guard";
COMMIT;
PRAGMA foreign_keys=ON;
