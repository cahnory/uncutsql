-- WARNING: Rebuilding ["main","users"] removes column data: "created_at".
-- Rebuild: run outside a transaction; stop on error, roll back and restore foreign_keys=ON.
PRAGMA foreign_keys=OFF;
BEGIN IMMEDIATE;
CREATE TABLE "temp"."__uncutsql_migration_guard" (violations INTEGER CHECK (violations = 0));
INSERT OR ROLLBACK INTO "temp"."__uncutsql_migration_guard" SELECT count(*) FROM "main"."sqlite_schema" WHERE type = 'view' OR (tbl_name = 'users' COLLATE NOCASE AND (type = 'trigger' OR (type = 'index' AND sql IS NOT NULL)));
INSERT OR ROLLBACK INTO "temp"."__uncutsql_migration_guard" SELECT count(*) FROM temp.sqlite_schema WHERE type = 'view' OR (type = 'trigger' AND tbl_name = 'users' COLLATE NOCASE);
CREATE TABLE "temp"."__uncutsql_drop_guard" (violation INTEGER CONSTRAINT "drop_if_empty: ""main"".""users"".""created_at"" contains data" CHECK (violation = 0));
INSERT OR ROLLBACK INTO "temp"."__uncutsql_drop_guard" SELECT 1 FROM "main"."users" WHERE "main"."users"."created_at" IS NOT NULL LIMIT 1;
DROP TABLE "temp"."__uncutsql_drop_guard";
CREATE TABLE "main"."__uncutsql_rebuild" ("id" INTEGER PRIMARY KEY, "email" TEXT NOT NULL, "nickname" TEXT);
INSERT OR ROLLBACK INTO "main"."__uncutsql_rebuild" ("id", "email", "nickname") SELECT "id", "email", "nickname" FROM "main"."users";
DROP TABLE "main"."users";
ALTER TABLE "main"."__uncutsql_rebuild" RENAME TO "users";
INSERT OR ROLLBACK INTO "temp"."__uncutsql_migration_guard" SELECT count(*) FROM pragma_foreign_key_check(NULL, 'main');
DROP TABLE "temp"."__uncutsql_migration_guard";
COMMIT;
PRAGMA foreign_keys=ON;