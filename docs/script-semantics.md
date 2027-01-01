# Script semantics inventory

Recorded by SCR-01-1 (2026-12-03, source at `4bc55a3`) for the [script semantics roadmap](roadmaps/script-semantics.md). [ADR 0036](adr/0036-script-semantics.md) decides how these statements apply. For each dialect and derived target, this page lists:

- every statement form that its migration lowering and encoding can write into a migration file, with the code that writes it;
- every statement form that its schema language (`Dialect.parse` + `Dialect.toDatabaseSchema`) accepts today.

Classes follow ADR 0036 Decision 1: **S** structural, **D** data, **T** session and transaction. Paths are relative to the repository root. `…` stands for a name, a list or a definition written by the dialect's codecs.

## Lines the CLI adds

These are comments, not statements. Static replay never reads them (roadmap invariant 2).

| Line                                                                                         | Written by                                                                                    |
| -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `-- uncutsql-chain v1 <parent sha256 or root> <schema digest>` (first line)                  | `libs/cli/src/generate.ts:289`; the digest is `schemaDigest` (`libs/cli/src/lock.ts:110-117`) |
| `-- uncutsql-down unavailable: <reason>`, the only line of a down file that cannot be undone | `unavailableDown`, `libs/cli/src/migration-pair.ts`                                           |
| `-- uncutsql-decisions: <json>`                                                              | `renderUp`, `libs/cli/src/workflow.ts:84-86`                                                  |
| `-- WARNING: <message>`                                                                      | each dialect's `encodeMigration` (cited below)                                                |

The down SQL is not commented: it is the whole of `NNNNNN.down.sql` ([ADR 0041](adr/0041-up-down-migration-files.md)).

## Drivers

No driver adds a statement to a migration file. The driver scripts split the file, check it against an allowlist and run each statement: `libs/sqlite-driver/src`, `libs/d1-driver/src/script.ts` (only the `defer_foreign_keys` and `foreign_key_check` pragmas, no transaction control: `:11`, `:50-66`), `libs/libsql-driver/src/script.ts`, `libs/postgresql-driver/src/script.ts`, `libs/mysql-driver/src/script.ts`, `libs/duckdb-driver/src/script.ts`. History rows are written by the drivers' own statements at apply time, not in the file.

## SQLite

### Emitted by migration lowering

`encodeMigrationOf` in `libs/sqlite/src/migration.ts` and `rebuildSteps` in `libs/sqlite/src/rebuild.ts`, with SQLite's profile (`sqliteLoweringProfile`, `migration.ts:194-199`: `INSERT OR ROLLBACK`, transaction envelope, foreign keys disabled around rebuilds, scratch tables in `temp`). Every table name is schema-qualified (`qualifiedTable`, `rebuild.ts:59-67`).

| Class | Form                                                                                                                                                                                                                                                                                                                        | Written by                                                         |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| T     | `BEGIN;`, or `BEGIN IMMEDIATE;` when the plan has a drop guard                                                                                                                                                                                                                                                              | `migration.ts:977-979`                                             |
| T     | `COMMIT;`                                                                                                                                                                                                                                                                                                                   | `migration.ts:985`, `:1052`, `:1072`, `:1081`                      |
| T     | `PRAGMA foreign_keys=OFF;` before `BEGIN`, `PRAGMA foreign_keys=ON;` after `COMMIT` (plans with a rebuild), preceded by the comment `-- Rebuild: run outside a transaction; …`                                                                                                                                              | `migration.ts:1074-1082`                                           |
| S     | `CREATE TABLE …` (new table, the codec's full definition)                                                                                                                                                                                                                                                                   | `CreateTable`, `migration.ts:950-951`                              |
| S     | `CREATE TABLE <schema>."__uncutsql_rebuild…" (…)`: the rebuild replacement, the after definition under a temporary name                                                                                                                                                                                                     | `rebuildSteps`, `rebuild.ts:199-205`                               |
| S     | `CREATE TABLE temp."__uncutsql_migration_guard" (violations INTEGER CHECK (violations = 0));`                                                                                                                                                                                                                               | `migration.ts:877-884`, `:1047`                                    |
| S     | `CREATE TABLE temp."__uncutsql_drop_guard…" (violation INTEGER CONSTRAINT "drop_if_empty: <table>[.<column>] contains data" CHECK (violation = 0));`                                                                                                                                                                        | `CheckDrop`, `migration.ts:915-929`                                |
| S     | `DROP TABLE …;` (dropped table, rebuilt table, scratch and guard tables)                                                                                                                                                                                                                                                    | `migration.ts:928`, `:954-955`, `:1051`, `:1069`; `rebuild.ts:226` |
| S     | `ALTER TABLE … RENAME TO …;` (table rename; rebuild replacement to the final name)                                                                                                                                                                                                                                          | `migration.ts:952-953`; `rebuild.ts:227`                           |
| S     | `ALTER TABLE … ADD COLUMN <column definition>;` (refused for the columns `unsupportedColumn` names, `migration.ts:133-158`)                                                                                                                                                                                                 | `migration.ts:956-962`                                             |
| S     | `CREATE [UNIQUE] INDEX …;` / `DROP INDEX …;`                                                                                                                                                                                                                                                                                | `migration.ts:941-944`                                             |
| S     | `CREATE VIEW …;` / `DROP VIEW …;`                                                                                                                                                                                                                                                                                           | `migration.ts:935-938`                                             |
| S     | `CREATE TRIGGER … END;` / `DROP TRIGGER …;`                                                                                                                                                                                                                                                                                 | `migration.ts:931-934`                                             |
| D     | `INSERT OR ROLLBACK INTO <replacement> (<columns>) SELECT <columns> FROM <table>;` (rebuild row copy)                                                                                                                                                                                                                       | `rebuild.ts:208-211`                                               |
| D     | `UPDATE <schema>.sqlite_sequence SET seq = max(seq, coalesce((SELECT seq FROM … WHERE name = '<old>' COLLATE NOCASE), 0)) WHERE name = '<replacement>';` and `INSERT INTO <schema>.sqlite_sequence (name, seq) SELECT … WHERE … AND NOT EXISTS (…);` (rebuild of an `AUTOINCREMENT` table; plain `INSERT` in every profile) | `rebuild.ts:212-223`                                               |
| D     | `INSERT OR ROLLBACK INTO <drop guard> SELECT 1 FROM <table> [WHERE <table>.<column> IS NOT NULL] LIMIT 1;`                                                                                                                                                                                                                  | `CheckDrop`, `migration.ts:927`                                    |
| D     | `INSERT OR ROLLBACK INTO <guard> SELECT count(*) FROM <schema>.sqlite_schema WHERE …;` (preflight: unknown views, triggers and indexes; also `temp.sqlite_schema`)                                                                                                                                                          | `migration.ts:1007-1045`                                           |
| D     | `INSERT OR ROLLBACK INTO <guard> SELECT count(*) FROM pragma_foreign_key_check(NULL, '<schema>');`                                                                                                                                                                                                                          | `migration.ts:1062-1068`                                           |
| D     | `SELECT * FROM <view> LIMIT 0;` (a retained view still resolves)                                                                                                                                                                                                                                                            | `VerifyView`, `migration.ts:939-940`, planned at `:869-873`        |

The rebuild writes, per table: the replacement `CREATE TABLE`, the row copy, the `sqlite_sequence` pair when both sides use `AUTOINCREMENT`, `DROP TABLE` of the old table and `ALTER TABLE … RENAME TO` (`rebuild.ts:163-229`). Indexes, views and triggers of a rebuilt table are dropped before and recreated after (`migration.ts:867-868`).

### Accepted by the schema language today

`sqliteStatements` (`libs/sqlite/src/schema-rule.ts:143-164`) dispatches on the word after `CREATE`. No other statement is accepted.

| Form                                                                                                                                          | Rule                                                             |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `CREATE [TEMP \| TEMPORARY] TABLE [IF NOT EXISTS] [schema.]name (…) [options]`                                                                | `codecs/create-table-statement`, `codecs/create-table-header.ts` |
| `CREATE [TEMP \| TEMPORARY] TABLE [IF NOT EXISTS] [schema.]name AS select`                                                                    | `codecs/create-table-as.ts`                                      |
| `CREATE [UNIQUE] INDEX [IF NOT EXISTS] …`                                                                                                     | `codecs/create-index`                                            |
| `CREATE [TEMP \| TEMPORARY] VIEW …`                                                                                                           | `codecs/create-view`                                             |
| `CREATE [TEMP \| TEMPORARY] TRIGGER …`                                                                                                        | `codecs/create-trigger`                                          |
| `BEGIN [IMMEDIATE]`, `COMMIT`, `PRAGMA foreign_keys=ON \| OFF` (S3-1)                                                                         | `codecs/session-statements.ts`                                   |
| `DROP TABLE \| INDEX \| VIEW \| TRIGGER [IF EXISTS] [schema.]name` (S3-2)                                                                     | `codecs/drop-statement.ts`                                       |
| `ALTER TABLE [schema.]t RENAME TO n \| ADD [COLUMN] <column definition>` (S3-3)                                                               | `codecs/alter-table.ts`                                          |
| `INSERT [OR ROLLBACK\|ABORT\|FAIL\|IGNORE\|REPLACE] INTO [schema.]t [(columns)] SELECT … \| VALUES (…), … \| DEFAULT VALUES` (S3-4, DMG-03-1) | `codecs/data-statements.ts`                                      |
| `… ON CONFLICT [(columns) [WHERE …]] DO NOTHING \| DO UPDATE SET column = value, … [WHERE …]`, repeatable, after an `INSERT` (DMG-03-1)       | `codecs/data-statements.ts`                                      |
| `UPDATE [schema.]t SET column = value, … [FROM …] [WHERE …]` (S3-4, DMG-03-1)                                                                 | `codecs/data-statements.ts`                                      |
| `DELETE FROM [schema.]t [WHERE …]` (DMG-03-1)                                                                                                 | `codecs/data-statements.ts`                                      |
| A query that starts with `SELECT` (S3-4)                                                                                                      | `codecs/data-statements.ts`                                      |

Every data statement above is name-checked in the structure at the statement and reported through `onDataStatement` with what it reads, writes and overwrites, "every table" when a name does not resolve (DMG-03-2, `data-resolution.ts`).

Emitted but not accepted: none.

## D1 (derived from SQLite)

D1 runs SQLite's lowering with `d1LoweringProfile` (`libs/d1/src/lowering.ts:31-36`), then checks statement sizes (`:83-111`). Differences from SQLite:

| Difference                     | Effect on the script                                                                                                                                                                                                                                                                                                           |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `abortStatement: "INSERT"`     | Every `INSERT OR ROLLBACK` of the SQLite table is a plain `INSERT`.                                                                                                                                                                                                                                                            |
| `envelope: "none"`             | No `BEGIN`, `COMMIT`, `PRAGMA` or rebuild comment: warning lines and body only (`migration.ts:980-982`).                                                                                                                                                                                                                       |
| `scratchSchema: "main"`        | The guard and drop-guard tables are created and dropped in `main`.                                                                                                                                                                                                                                                             |
| `referencedRebuild: "closure"` | Every table that references a rebuilt table is rebuilt with it, its replacement referencing the parent's replacement (`migration.ts:345-352`). The script writes all replacements and copies parents first, then the drops children first, then the renames parents first (`migration.ts:904-911`). Foreign keys stay enabled. |

D1 accepts SQLite's schema language unchanged (`libs/d1/src/dialect.ts:10-21`). Every form above replays statically (S4-1, [record](../libs/d1/DEVELOPMENT.md#static-replay-adr-0036-s4-1)).

## libSQL (derived from SQLite)

libSQL runs SQLite's lowering with the libSQL model and grammar and SQLite's script fields (`libs/libsql/src/model.ts:33-36`), so it emits the SQLite forms, with libSQL's codecs: the table option `RANDOM ROWID` (`libs/libsql/src/grammar.ts:18-19`) and the vector column types (`libs/libsql/src/vector.ts`). Its schema language is SQLite's statements over that grammar. Every form it emits replays statically (S4-2, [record](../libs/libsql/DEVELOPMENT.md#static-replay-adr-0036-s4-2)).

## PostgreSQL

### Emitted by migration lowering

`encodeMigration` and `encodeOperation` in `libs/postgresql/src/migration/encode.ts`. The script is the warning lines, `BEGIN;`, one statement per operation, `COMMIT;`, then the steps that run outside the transaction (`:314-345`). Every name is schema-qualified.

| Class | Form                                                                                                                                                                                                                                                                         | Written by                                                           |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| T     | `BEGIN;` … `COMMIT;`                                                                                                                                                                                                                                                         | `encode.ts:341-343`                                                  |
| —     | Steps after `COMMIT` (`CREATE INDEX CONCURRENTLY`, `DROP INDEX CONCURRENTLY`, `COMMENT ON INDEX`), preceded by a comment                                                                                                                                                     | `plan.ts:43-49`; `encode.ts:302-304`, `:337-344`                     |
| S     | `CREATE SCHEMA …` / `DROP SCHEMA …`                                                                                                                                                                                                                                          | `encode.ts:184-191`                                                  |
| S     | `CREATE EXTENSION …` / `ALTER EXTENSION … UPDATE TO '…'` / `DROP EXTENSION …`                                                                                                                                                                                                | `encode.ts:192-205`                                                  |
| S     | `CREATE TYPE … AS ENUM (…)` / `DROP TYPE …` / `ALTER TYPE … RENAME TO …` / `ALTER TYPE … RENAME VALUE '…' TO '…'` / `ALTER TYPE … ADD VALUE '…' [BEFORE '…']`                                                                                                                | `encode.ts:206-218`; ordered by `enumOperations`, `lower.ts:662-705` |
| S     | `CREATE TABLE …` (no foreign keys, every constraint named: `plan.ts:73`) / `DROP TABLE a[, b …]` / `ALTER TABLE … RENAME TO …`                                                                                                                                               | `encode.ts:219-226`                                                  |
| S     | `ALTER TABLE … ADD COLUMN …` (no `REFERENCES`), `DROP COLUMN …`, `RENAME COLUMN … TO …`                                                                                                                                                                                      | `encodeAction`, `encode.ts:115-134`                                  |
| S     | `ALTER TABLE … ALTER COLUMN … DROP DEFAULT`, `SET DEFAULT …`, `SET NOT NULL`, `DROP NOT NULL`, `DROP IDENTITY`, `DROP EXPRESSION`, `SET EXPRESSION AS (…)`, `TYPE … [COLLATE …] [USING …]`, `ADD GENERATED … AS IDENTITY [(…)]`, `SET GENERATED …` / `SET <identity option>` | `encode.ts:135-178`                                                  |
| S     | `ALTER TABLE … ADD [CONSTRAINT …] <table constraint>`, `DROP CONSTRAINT …`, `RENAME CONSTRAINT … TO …`                                                                                                                                                                       | `encode.ts:120-128`                                                  |
| S     | `CREATE [UNIQUE] INDEX [CONCURRENTLY] …` / `DROP INDEX [CONCURRENTLY] …`                                                                                                                                                                                                     | `encode.ts:229-232`                                                  |
| S     | `CREATE TRIGGER …` (the schema codec's form) / `DROP TRIGGER … ON …`                                                                                                                                                                                                         | `encode.ts:233-236`                                                  |
| S     | `CREATE [MATERIALIZED] VIEW …` / `DROP [MATERIALIZED] VIEW …`                                                                                                                                                                                                                | `encode.ts:237-240`                                                  |
| S     | `CREATE SEQUENCE …` (no `OWNED BY`) / `DROP SEQUENCE a[, b …] RESTRICT` / `ALTER SEQUENCE … RENAME TO …`, `OWNED BY …`, `OWNED BY NONE`, `[AS <type>] <options>` (never `RESTART`)                                                                                           | `encode.ts:241-253`, `:84-112`                                       |
| S     | `CREATE [OR REPLACE] FUNCTION …` (the schema codec's form) / `DROP FUNCTION f(<types>)[, …] RESTRICT`                                                                                                                                                                        | `encode.ts:254-264`                                                  |
| S     | `COMMENT ON <target> IS '…'` / `COMMENT ON <target> IS NULL`                                                                                                                                                                                                                 | `encode.ts:265-274`                                                  |
| D     | `LOCK TABLE … IN ACCESS EXCLUSIVE MODE` (before a drop guard)                                                                                                                                                                                                                | `encode.ts:275-276`; `lower.ts:2427`                                 |
| S     | `CREATE TEMPORARY TABLE "__uncutsql_drop_guard" (reason text NOT NULL, violation integer NOT NULL CHECK (violation = 0)) ON COMMIT DROP`                                                                                                                                     | `encode.ts:298-299`, `:321-332`                                      |
| D     | `INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT '<reason>', 1 FROM … [WHERE … IS NOT NULL] LIMIT 1`                                                                                                                                                  | `CheckEmpty`, `encode.ts:277-289`                                    |
| S     | `DROP TABLE pg_temp."__uncutsql_drop_guard"`                                                                                                                                                                                                                                 | `encode.ts:300`                                                      |

Enum value removal and reordering are refused by lowering (`UnsupportedEnumValueRemoval`, `UnsupportedEnumValueOrder`, `lower.ts:613-631`): its message asks for a new type, which the migration creates, converts the columns to through text (`ALTER COLUMN … TYPE … USING`, `casts.ts:115`) and then drops the old type.

### Accepted by the schema language today

`postgresqlStatementMembers` (`libs/postgresql/src/codecs/schema.ts:109-165`) dispatches on `CREATE <word>`, `ALTER <word>`, `COMMENT` and `DECLARE EXTERNAL <word>`; `toDatabaseSchema` applies them in source order (`libs/postgresql/src/database.ts:1298-1360`).

| Form                                                                                                                                  | Rule                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `CREATE SCHEMA [IF NOT EXISTS] …`                                                                                                     | `codecs/create-schema.ts`                                          |
| `CREATE EXTENSION [IF NOT EXISTS] …`                                                                                                  | `codecs/create-extension.ts`                                       |
| `CREATE [OR REPLACE] FUNCTION …`                                                                                                      | `codecs/create-function.ts`                                        |
| `CREATE [UNIQUE] INDEX [CONCURRENTLY] [IF NOT EXISTS] …`                                                                              | `codecs/create-index.ts:57-67`                                     |
| `CREATE SEQUENCE [IF NOT EXISTS] …` (no `TEMP`, `UNLOGGED`)                                                                           | `codecs/create-sequence.ts`                                        |
| `CREATE TABLE [IF NOT EXISTS] …` (no `TEMP`, `UNLOGGED`, `GLOBAL`, `LOCAL`)                                                           | `codecs/create-table`, refusals at `create-table.ts:122-125`       |
| `CREATE [OR REPLACE] [CONSTRAINT] TRIGGER …`                                                                                          | `codecs/create-trigger.ts`                                         |
| `CREATE TYPE … AS ENUM (…)`                                                                                                           | `codecs/create-type.ts:24-30`, `:161`                              |
| `CREATE VIEW …`, `CREATE MATERIALIZED VIEW [IF NOT EXISTS] …` (no `OR REPLACE`, `TEMP`, `RECURSIVE`)                                  | `codecs/create-view.ts:24-70`                                      |
| `ALTER TABLE [ONLY] … ADD [CONSTRAINT …] <table constraint>` and `ALTER TABLE [ONLY] … ALTER [COLUMN] … SET DEFAULT …`, one action    | `codecs/alter-table.ts:165-265`; applied at `database.ts:964-1030` |
| `ALTER SEQUENCE … OWNED BY …`                                                                                                         | `codecs/alter-sequence.ts:22-56`                                   |
| `ALTER TYPE … ADD VALUE '…' [BEFORE \| AFTER '…']`                                                                                    | `codecs/create-type.ts:32-39`, `:198-199`                          |
| `COMMENT ON <target> IS '…'` (not `IS NULL`)                                                                                          | `codecs/comment.ts:61-66`, `:152-153`; `encode.ts:272`             |
| `DECLARE EXTERNAL {EXTENSION \| FUNCTION \| TABLE \| TYPE} …` (UncutSQL's declaration of objects outside the managed scope, ADR 0024) | `codecs/declare-external.ts`                                       |

Added by S5-1: `DROP TABLE a[, b …]` (`codecs/drop-table.ts`) and `ALTER TABLE … RENAME TO`, `ADD COLUMN`, `DROP COLUMN`, `RENAME COLUMN`, `DROP CONSTRAINT`, `RENAME CONSTRAINT` (`codecs/alter-table.ts`, applied by `model/alterations.ts`). Also the `ALTER TABLE … ALTER [COLUMN]` actions of the emitted table above (`SET DEFAULT` now replaces a default); `SET DATA TYPE` and `RESTART` are not accepted.

Added by S5-2: `DROP INDEX [CONCURRENTLY] i`, `DROP [MATERIALIZED] VIEW v` and `DROP TRIGGER x ON t`, one object each (`codecs/drop-objects.ts`).

Added by S5-3: `DROP TYPE t` (`codecs/drop-objects.ts`) and `ALTER TYPE … RENAME TO` and `RENAME VALUE` (`codecs/create-type.ts`), applied by `model/type-changes.ts`.

Added by S5-4: `DROP SEQUENCE a[, b …] RESTRICT` and `DROP FUNCTION f(<types>)[, …] RESTRICT` (`codecs/drop-objects.ts`), and `ALTER SEQUENCE … RENAME TO`, `OWNED BY NONE` and `[AS <type>] <options>` (`codecs/alter-sequence.ts`).

Added by S5-5: `DROP SCHEMA s` and `DROP EXTENSION e` (`codecs/drop-objects.ts`), `ALTER EXTENSION e UPDATE TO v` (`codecs/create-extension.ts`) and `COMMENT ON <target> IS NULL` (`codecs/comment.ts`).

Added by S5-6: `BEGIN` and `COMMIT`, `LOCK TABLE t IN ACCESS EXCLUSIVE MODE` and `INSERT INTO t [(columns)] <query>` (`codecs/session-data.ts`), and `CREATE TEMPORARY \| TEMP TABLE … [ON COMMIT DROP]` (`codecs/create-table`), applied by `model/temporary-tables.ts`. Every emitted form is now accepted.

Added by DMG-03-3 (`codecs/data-statements.ts`, `codecs/session-data.ts`): `UPDATE [ONLY] t [[AS] a] SET column = value, … [FROM item] [WHERE …]`, `DELETE FROM [ONLY] t [[AS] a] [USING item] [WHERE …]`, `INSERT INTO t [(columns)] <query> \| VALUES (…), … \| DEFAULT VALUES`, with `OVERRIDING { SYSTEM \| USER } VALUE` before a query or `VALUES` (DMG-07-4), with `ON CONFLICT [(columns) [WHERE …]] DO NOTHING \| DO UPDATE SET column = value, … [WHERE …]`, and `TRUNCATE [TABLE] t, …`; a value is an expression or `DEFAULT`. They have no structural effect on replay: every table and column they name must resolve in the structure at the statement (undeclared ones are `UndeclaredTable` / `UndeclaredColumn` at the statement; a write to a view is "not supported yet"), and each is reported through `onDataStatement` with what it reads, writes and overwrites (DMG-03-4, `model/data-resolution.ts`). Still "not supported yet": `RETURNING`, `WITH`, `MERGE`, `ON CONFLICT ON CONSTRAINT`, `SET (columns) = …`, a FROM or USING list with commas, `TRUNCATE ONLY`, `RESTART IDENTITY` and `CASCADE`. `DO $ … $` is refused: "DO blocks are not supported yet: their body is PL/pgSQL, so write the statements directly". The driver runs `UPDATE`, `DELETE FROM`, `INSERT INTO` and `TRUNCATE` between `BEGIN` and `COMMIT`, never after it.

## MySQL

### Emitted by migration lowering

`encodeMigrationOf` and `encodeStatement` in `libs/mysql/src/migration/encode.ts`. The script is a fixed first comment line (`mysqlScriptHeader`, `profile.ts:54-56`), the warning lines, then one statement per line; it never holds transaction control, `SET`, `USE` or `LOCK` (`encode.ts:11-16`, `:183-206`).

| Class | Form                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Written by                                                                                      |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| S     | `ALTER TABLE … ADD CONSTRAINT __uncutsql_guard_<n> CHECK (FALSE)` or `CHECK (<column> IS NULL)` (drop guard)                                                                                                                                                                                                                                                                                                                                                                                        | `encode.ts:107-122`; `lower.ts:620-629`                                                         |
| S     | `CREATE DATABASE …` / `ALTER DATABASE … CHARACTER SET = … COLLATE = …` / `DROP DATABASE …`                                                                                                                                                                                                                                                                                                                                                                                                          | `encode.ts:123-131`                                                                             |
| S     | `DROP VIEW a[, b …]` / `CREATE VIEW …`                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `encode.ts:132-133`, `:170-171`                                                                 |
| S     | `DROP TABLE a, b …` (one statement: `dropTables: "multiTable"`)                                                                                                                                                                                                                                                                                                                                                                                                                                     | `encode.ts:134-135`; `profile.ts:14-17`                                                         |
| S     | `RENAME TABLE a TO b[, c TO d …]` (targets keep their database)                                                                                                                                                                                                                                                                                                                                                                                                                                     | `encode.ts:136-145`                                                                             |
| S     | `CREATE TABLE … (<elements>) [options]` on one line                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `encode.ts:146-160`                                                                             |
| S     | `ALTER TABLE … <action>[, <action> …]` with the actions `ADD COLUMN`, `MODIFY COLUMN`, `CHANGE COLUMN … ` (each `[FIRST \| AFTER …]`), `DROP COLUMN`, `RENAME COLUMN … TO …`, `ALTER COLUMN … SET DEFAULT …`, `ALTER COLUMN … DROP DEFAULT`, `ADD PRIMARY KEY (…)`, `ADD <index element>`, `ADD CONSTRAINT … CHECK (…)`, `ADD CONSTRAINT … FOREIGN KEY …`, `DROP PRIMARY KEY`, `DROP INDEX …`, `RENAME INDEX … TO …`, `DROP FOREIGN KEY …`, `DROP CHECK …`, `DEFAULT CHARACTER SET = … COLLATE = …` | `encodeAction`, `encode.ts:40-99`, `:161-169`; one statement per table and phase, `alter.ts:82` |

Added by MYF-07: type-change guards, `ALTER TABLE … ADD CONSTRAINT __uncutsql_guard_<n> CHECK (…)`, added before the change and dropped by the converting `ALTER TABLE` with `DROP CHECK __uncutsql_guard_<n>`.

Added by MYF-09: the fallback `UPDATE` that writes a literal into the values that do not convert, and the expand, fill and contract layout, marked with `-- Expand`, `-- Fill` and `-- Contract` comments and named `__uncutsql_old_<name>` for the old objects (`migration/encode.ts:172-215`).

Added by MYF-12: a compacted baseline's `INSERT` statements, one per table with rows, after its tables and checks (`migration/baseline.ts`).

### Accepted by the schema language today

`mysqlStatementMembers` (`libs/mysql/src/codecs/schema.ts`) dispatches on the verb and the word after it.

| Form                                                                                         | Rule                                                   |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `CREATE {DATABASE \| SCHEMA} [IF NOT EXISTS] … [options]`                                    | `codecs/create-database.ts`                            |
| `CREATE [UNIQUE \| FULLTEXT \| SPATIAL] INDEX …`                                             | `codecs/create-index.ts`                               |
| `CREATE TABLE [IF NOT EXISTS] …` (no `TEMPORARY`, `LIKE` or query)                           | `codecs/create-table`, refusal at `create-table.ts:42` |
| `CREATE [OR REPLACE] [SQL SECURITY {DEFINER \| INVOKER}] VIEW …` (no `ALGORITHM`, `DEFINER`) | `codecs/create-view.ts:44-57`                          |
| `ALTER {DATABASE \| SCHEMA} name <charset and collation options>`                            | `codecs/database-changes.ts` (S6-1)                    |
| `DROP {DATABASE \| SCHEMA} name` (no `IF EXISTS`)                                            | `codecs/database-changes.ts` (S6-1)                    |
| `DROP TABLE a[, b …]`, `DROP VIEW a[, b …]` (no `IF EXISTS`, `CASCADE` or `RESTRICT`)        | `codecs/table-changes.ts` (S6-2)                       |
| `RENAME TABLE a TO b[, c TO d …]`                                                            | `codecs/table-changes.ts` (S6-2)                       |
| `ALTER TABLE t <column actions and DEFAULT CHARACTER SET>[, …]` (`COLUMN` required)          | `codecs/alter-table.ts` (S6-3)                         |
| `ALTER TABLE t <key and constraint actions of the emitted list>[, …]` (no `DROP CONSTRAINT`) | `codecs/alter-table.ts` (S6-4)                         |

Every emitted form is accepted.

Added by MYF-05 (`codecs/data-statements.ts`): single-table `UPDATE [db.]t [AS a] SET column = value, … [WHERE …]`, `DELETE FROM [db.]t [WHERE …]`, `INSERT INTO [db.]t [(columns)] VALUES (…), …` and `TRUNCATE [TABLE] [db.]t`. They have no structural effect on replay. Added by MYF-03 (`codecs/declare-external.ts`): `DECLARE EXTERNAL TABLE [db.]t (…)`, which migrations never write.

## MariaDB (derived from MySQL)

MariaDB runs MySQL's lowering with `mariadbLoweringProfile` (`libs/mariadb/src/lowering.ts:61-72`). Differences from MySQL:

| Difference                                          | Effect on the script                                                             |
| --------------------------------------------------- | -------------------------------------------------------------------------------- |
| `dropCheck: "dropConstraint"`                       | `ALTER TABLE … DROP CONSTRAINT …` instead of `DROP CHECK …` (`encode.ts:48-51`). |
| `dropTables: "perTable"`                            | One `DROP TABLE …` per table, in the same order.                                 |
| `renameRule` keeps names (P14, `lowering.ts:53-54`) | `RENAME TABLE` keeps every constraint name; MySQL renames derived names.         |
| `scriptHeader`                                      | `-- MariaDB commits each statement: …` (`lowering.ts:56-58`).                    |

Its schema language is MySQL's statements with MariaDB's type names, key parts and column attributes (`libs/mariadb/src/grammar.ts`), plus `ALTER TABLE t DROP CONSTRAINT c` (S6-5). Every emitted form is accepted.

MariaDB refuses the data statements and `DECLARE EXTERNAL TABLE`, and emits none of the MYF forms above.

## DuckDB

### Emitted by migration lowering

`encodeMigration` and `encodeStatement` in `libs/duckdb/src/migration/encode.ts`. The script is the warning lines, `BEGIN;`, one statement per line and `COMMIT;` (`:108-126`). It never writes `SET`, `PRAGMA`, `ATTACH` and the other forms listed at `:10-16`.

| Class | Form                                                                                                                                                                                                                                          | Written by                                      |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| T     | `BEGIN;` … `COMMIT;`                                                                                                                                                                                                                          | `encode.ts:123-125`                             |
| D     | `SELECT error('<message>') FROM … [WHERE … IS NOT NULL] LIMIT 1` (drop guard)                                                                                                                                                                 | `encode.ts:68-74`                               |
| S     | `CREATE SCHEMA …` / `DROP SCHEMA …`                                                                                                                                                                                                           | `encode.ts:75-78`                               |
| S     | `CREATE VIEW …` / `DROP VIEW …`                                                                                                                                                                                                               | `encode.ts:79-80`, `:103-104`                   |
| S     | `CREATE [UNIQUE] INDEX …` / `DROP INDEX …`                                                                                                                                                                                                    | `encode.ts:81-82`, `:101-102`                   |
| S     | `CREATE TABLE …` / `DROP TABLE …` / `ALTER TABLE … RENAME TO …`                                                                                                                                                                               | `encode.ts:85-92`                               |
| S     | `ALTER TABLE … ADD COLUMN …`, `ADD PRIMARY KEY (…)`, `ADD UNIQUE (…)`, `DROP COLUMN …`, `RENAME COLUMN … TO …`, `ALTER COLUMN … DROP DEFAULT`, `SET DEFAULT …`, `SET NOT NULL`, `DROP NOT NULL`, `SET DATA TYPE …` (one action per statement) | `encodeAction`, `encode.ts:39-62`, `:89-90`     |
| S     | `CREATE TEMPORARY TABLE "__uncutsql_copy_…" AS SELECT <columns> FROM …` (rebuild copy out)                                                                                                                                                    | `CopyOut`, `encode.ts:83-84`                    |
| D     | `INSERT INTO … (<columns>) SELECT <column or CAST(column AS type)>, … FROM temp."__uncutsql_copy_…"` (rebuild copy in)                                                                                                                        | `CopyIn`, `encode.ts:93-98`; `rebuild.ts:33-72` |
| S     | `DROP TABLE temp."__uncutsql_copy_…"`                                                                                                                                                                                                         | `DropCopy`, `encode.ts:99-100`                  |

A rebuild drops the table's indexes, copies the surviving columns out (parents first), drops the table (children first), creates it again, copies the rows in and drops the copy (`libs/duckdb/src/migration/lower.ts:679-745` and the later phases).

### Accepted by the schema language today

`duckdbStatementMembers` (`libs/duckdb/src/codecs/schema.ts`) dispatches on the verb and the word after it.

| Form                                                                                | Rule                           |
| ----------------------------------------------------------------------------------- | ------------------------------ |
| `CREATE SCHEMA [IF NOT EXISTS] …`                                                   | `codecs/create-schema.ts`      |
| `CREATE [UNIQUE] INDEX …` (no `IF NOT EXISTS`)                                      | `codecs/create-index.ts`       |
| `CREATE TABLE [IF NOT EXISTS] …`                                                    | `codecs/create-table`          |
| `CREATE VIEW …` (no `IF NOT EXISTS`)                                                | `codecs/create-view.ts`        |
| `BEGIN`, `COMMIT`                                                                   | `codecs/session.ts` (S7-1)     |
| `DROP {SCHEMA \| TABLE \| VIEW \| INDEX} …` (one name; no `IF EXISTS` or `CASCADE`) | `codecs/drop.ts` (S7-1)        |
| `ALTER TABLE …` with the actions of the emitted list                                | `codecs/alter-table.ts` (S7-2) |
| `CREATE {TEMP \| TEMPORARY} TABLE … AS SELECT <column or cast>, … FROM …`           | `codecs/data.ts` (S7-3)        |
| `INSERT INTO … (<columns>) SELECT <column or cast>, … FROM …`                       | `codecs/data.ts` (S7-3)        |
| `SELECT error('…') FROM … [WHERE … IS NOT NULL] LIMIT 1`                            | `codecs/data.ts` (S7-3)        |

Every emitted form is accepted.
