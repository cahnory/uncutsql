# @uncutsql/cli

The `uncutsql` command: check and format SQL schema files, generate and apply migrations, and
generate TypeScript code from your schema.

The CLI does not know any SQL dialect by itself. You install a **dialect** package (how to
read and write SQL) and, to run migrations, a **driver** package (how to reach the database).

- [Install](#install)
- [Configuration](#configuration)
- [Schema files](#schema-files)
- [Commands](#commands)
- [Everyday workflow](#everyday-workflow)
- [Confirm external objects](#confirm-external-objects)
- [Review removals and renames](#review-removals-and-renames)
- [Drafts and data migrations](#drafts-and-data-migrations)
- [External objects at `apply` and `down`](#external-objects-at-apply-and-down)
- [Roll back a migration](#roll-back-a-migration)
- [Rebase migrations](#rebase-migrations)
- [Start from an existing database](#start-from-an-existing-database)
- [Compact old migrations](#compact-old-migrations)
- [Generate code](#generate-code)
- [Use in CI](#use-in-ci)
- [Migration files and the lock](#migration-files-and-the-lock)
- [Exit codes](#exit-codes)
- [Programmatic use](#programmatic-use)

## Install

Node.js 22.19 or later is required. The SQLite, Cloudflare D1 and libSQL drivers need Node.js 24.11
or later.

```sh
# SQLite
npm install --save-dev @uncutsql/cli @uncutsql/sqlite @uncutsql/sqlite-driver
# PostgreSQL
npm install --save-dev @uncutsql/cli @uncutsql/postgresql @uncutsql/postgresql-driver
```

The driver is only needed by the commands that open a database
(`apply`, `up`, `down`, `adopt`, `extract`, `compact`).

Experimental dialects also exist for MySQL, MariaDB, DuckDB, Cloudflare D1 and libSQL
(`@uncutsql/mysql`, `@uncutsql/mariadb`, `@uncutsql/duckdb`, `@uncutsql/d1`, `@uncutsql/libsql`
and their `-driver` packages). They are proofs of concept, not actively developed: see
[Experimental dialects](../../README.md#experimental-dialects). The CLI loads them only once your
configuration accepts them: see [Experimental plugins](../../README.md#experimental-plugins).

Then set up the project:

```sh
npx uncutsql init
```

`init` asks which dialect and driver to use and where the schema and migrations live, shows a
summary, and writes the files once you confirm. It never overwrites existing schema files or
migrations, and it reuses a configuration it finds. Run it again at any time to complete a
partial setup. To set up a configuration with another name, pass `--config db/reporting.json`
(and use the same option with every later command).

## Configuration

```json
{
  "$schema": "./node_modules/@uncutsql/cli/schemas/config.schema.json",
  "dialect": "@uncutsql/sqlite",
  "driver": "@uncutsql/sqlite-driver",
  "schema": "./db/schema",
  "migrations": "./db/migrations"
}
```

| Key                   | Meaning                                                                                                     | Default                                     |
| --------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| `dialect`             | Dialect module: a package name, a relative or absolute path, or a `file:` URL.                              | none (required)                             |
| `driver`              | Driver module, same forms. Only needed to open a database.                                                  | none                                        |
| `experimentalDialect` | Accept this experimental dialect, by name. See [Experimental plugins][experimental].                        | none                                        |
| `experimentalDriver`  | Accept this experimental driver, by name.                                                                   | none                                        |
| `schema`              | Schema file or directory.                                                                                   | none                                        |
| `migrations`          | Directory holding the numbered migrations and `uncutsql.lock.json`.                                         | `./migrations`                              |
| `decisions`           | Decision file read by `generate` and `migration`.                                                           | `uncutsql.decisions.json`                   |
| `managedSchemas`      | Schemas or databases that UncutSQL manages (PostgreSQL and MySQL). See [Managed schemas](#managed-schemas). | Dialect defaults and the schemas you create |
| `mappers`             | Named mapper profiles for code generation. See [Generate code](#generate-code).                             | none                                        |
| `generators`          | Named code generators. See [Generate code](#generate-code).                                                 | none                                        |

[experimental]: ../../README.md#experimental-plugins

Paths and package names in the configuration resolve from the configuration file's directory.
The `$schema` line is optional and gives completion and validation in editors.

**Where the configuration is found.** In the current directory, in this order: the `uncutsql`
key of `package.json`, `.uncutsqlrc.json`, `.uncutsqlrc.jsonc`, then `uncutsql.config.json`,
`.jsonc`, `.js`, `.cjs`, `.mjs`, `.ts`, `.cts` or `.mts`. Parent directories are not searched.
`--config <file>` selects a file explicitly.

**Comments in JSON files.** Every JSON file the CLI reads, configuration and decision files
included, may contain `//` and `/* */` comments and trailing commas, whatever its extension.
`uncutsql init` keeps them when it updates a configuration.

**TypeScript or JavaScript configuration.** Use `defineConfig` for completion:

```ts
// uncutsql.config.ts
import { defineConfig } from "@uncutsql/cli";

export default defineConfig({
  dialect: "@uncutsql/sqlite",
  driver: "@uncutsql/sqlite-driver",
  schema: "./db/schema",
  migrations: "./db/migrations",
});
```

**Command-line overrides.** `--dialect`, `--driver`, `--experimental-dialect`,
`--experimental-driver`, `--schema` and `--migrations` override the configuration for one command. Paths given on the command line resolve from the current
directory, and positional arguments take precedence over these flags.

### Managed schemas

PostgreSQL and MySQL support managed schemas. For example:

```json
{ "dialect": "@uncutsql/postgresql", "managedSchemas": ["public", "app"] }
```

Without `managedSchemas`, UncutSQL manages the dialect's predefined schemas and every schema
that your schema files create. PostgreSQL predefines `public`; MySQL manages the connection
database and every database that your schema files create. With `managedSchemas`, the list is
authoritative and `generate`, `diff <schema>` and `codegen` check your files against it.
PostgreSQL requires `public` in the list. MySQL accepts an empty list, which manages only the
connection database; that database is always managed, even when it is not listed.

Entries are schema or database names exactly as the database stores them: case-sensitive and
without SQL quotes (`"App"` is the schema created by `CREATE SCHEMA "App"`). MySQL diagnostics
call these entries `Database`. The MySQL dialect is experimental, so its configuration also
needs `"experimentalDialect": "mysql"`. There is no command-line option.

| Error                                                                                   | Fix                                            |
| --------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `managedSchemas must be a list of nonempty schema names`                                | Use a list of nonempty names; remove empties.  |
| `managedSchemas cannot be empty: it must include "public"`                              | Add the required names (PostgreSQL: `public`). |
| `managedSchemas lists "app" more than once`                                             | Remove the duplicate.                          |
| `managedSchemas must include "public": an unmanaged public schema is not supported yet` | Add `public` (PostgreSQL).                     |
| `Schema app is created by the schema files but is not in managedSchemas; …`             | Add the schema to the list.                    |
| `Schema app is in managedSchemas but no schema file creates it`                         | Create the schema in your files, or remove it. |
| `Database app is created by the schema files but is not in managedSchemas; …`           | Add the database to the list (MySQL).          |
| `Database app is in managedSchemas but no schema file creates it`                       | Create the database, or remove it (MySQL).     |
| `managedSchemas is not supported by the sqlite dialect yet`                             | Remove the key; this dialect has no support.   |

## Schema files

A schema is either:

- a **single file** of any name, such as `schema.uncut.sql`; or
- a **directory**: every `*.uncut.sql` file inside it, recursively. The files load in dependency
  order, and in sorted path order where nothing orders them. Split it the way you like, for example
  `users.uncut.sql` and `blog/posts.uncut.sql`. A table can reference a table declared in another
  file.

Each file holds complete `CREATE` statements separated by semicolons; the last semicolon is
optional. An empty file is an empty schema. Wherever a schema is expected, `-` reads it from
standard input.

**Dependency order (PostgreSQL).** A file comes after the files that declare what its statements
need. Among the files that can come next, the first in path order goes first. So for these, the
file names do not matter:

- a table `INHERITS` or `PARTITION OF` a table, `LIKE` a table or view, or `OF` a type;
- the table that any `ALTER TABLE` changes, and the parent of `ALTER TABLE … INHERIT` or the
  partition of `ATTACH PARTITION`;
- both indexes of an `ALTER INDEX … ATTACH PARTITION`;
- a user type used by a column (added or changed), a cast, a composite attribute, a domain or a
  routine signature;
- a schema, when another file's object is in it.

Foreign keys do not order files, and a function, sequence or extension used by a file is not
ordered either: name the file that uses it so that it sorts after the file that declares it, as
before. Migrations are never reordered, because their order is the order they run. SQLite,
libSQL and D1 keep path order.

If two files need each other, every command that reads the directory refuses it and names the
statement and file of each step:

```text
schema: the files need each other, so no load order declares everything before its use:
  schema/a.uncut.sql statement 2 needs table public.b_parent, declared in schema/b.uncut.sql
  schema/b.uncut.sql statement 4 needs table public.a_parent, declared in schema/a.uncut.sql
Move one of these statements into the other file, or split a file so that no two files need each other.
```

Move one of the statements into the other file, or split a file. A statement that names a table no
file declares is reported as before (`UndeclaredTable`), in its own file.

## Commands

All commands accept `--config`, `--dialect`, `--driver`, `--experimental-dialect`,
`--experimental-driver`, `--schema` and `--migrations`, and `--help`.

| Command                                              | What it does                                                                                                                                  |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `uncutsql init`                                      | Create or complete the project configuration.                                                                                                 |
| `uncutsql check [schema]`                            | Validate the schema syntax and report statements that are not supported yet, opaque or unmatched transaction statements. Nothing is executed. |
| `uncutsql format [schema]`                           | Print the schema as canonical SQL on stdout. Files are never modified.                                                                        |
| `uncutsql diff [schema]`                             | Show what changed since the last generated migration, as JSON. Read-only.                                                                     |
| `uncutsql` (no command)                              | Same as `uncutsql diff`.                                                                                                                      |
| `uncutsql diff <before> <after>`                     | Compare two schemas.                                                                                                                          |
| `uncutsql migration <before> <after>`                | Print the migration SQL between two schemas, without writing a migration.                                                                     |
| `uncutsql decisions <before> <after>`                | Print migration decision questions between two schemas, as JSON.                                                                              |
| `uncutsql generate [schema] [migrations]`            | Write the next numbered migration and update the lock, or a [draft](#drafts-and-data-migrations).                                             |
| `uncutsql finalize [migrations]`                     | Check the draft and publish it as the next migration.                                                                                         |
| `uncutsql discard [migrations]`                      | Remove the draft.                                                                                                                             |
| `uncutsql verify [migrations]`                       | Check the whole migration chain and the lock, without a database.                                                                             |
| `uncutsql ci [migrations]`                           | Run the CI checks and print one report (text, markdown or JSON). See [Continuous integration](../../docs/ci.md).                              |
| `uncutsql apply <database> [migrations]`             | Apply pending migrations. `up` is an alias.                                                                                                   |
| `uncutsql down <database> [migrations]`              | Roll back the most recently applied migration.                                                                                                |
| `uncutsql extract <database> [destination]`          | Write the schema of an existing database.                                                                                                     |
| `uncutsql adopt <database> <N> [migrations]`         | Mark migrations 1 to N as already applied to an existing database.                                                                            |
| `uncutsql compact <N> [migrations]`                  | Replace migrations 1 to N with a single baseline.                                                                                             |
| `uncutsql rebase --onto <dir> [schema] [migrations]` | Replay this branch's migrations after another chain. See [Rebase migrations](#rebase-migrations).                                             |
| `uncutsql codegen [generator]`                       | Run the configured code generators.                                                                                                           |

`adopt` and `compact` accept `--replay-database <url>`: an empty database to replay the migrations
in, for drivers that replay in a database. Drivers that replay in memory ignore it. It has no
configuration key, because the URL can carry credentials.

`check` reads an explicit or configured `NNNNNN.down.sql` or `draft.down.sql` against the schema
after its up and reports the down's errors. It succeeds with `Skipped standalone down SQL` and the
reason for any other `*.down.sql` file, a baseline or unavailable down, and when the migrations
through the up cannot be read or replayed (for example, an edited down of the latest migration no
longer matches the lock). `uncutsql verify` checks the migration pairs.

`format` drops comments and normalizes quoting and spacing, so use it to see how UncutSQL reads
a schema rather than to rewrite your files.

The `<database>` target depends on the driver: a file path for SQLite, a
`postgresql://user@host/db` URI for PostgreSQL, a `mysql://user@host/db` URL for MySQL. See
each driver's README for details and how to pass passwords.

## Everyday workflow

1. Edit the schema files.
2. `uncutsql diff` to see the changes UncutSQL detects.
3. `uncutsql generate` to write the next migration, for example `migrations/000002.up.sql` and `migrations/000002.down.sql`.
4. Read the generated SQL and the printed [cost preview](#cost-preview). Warnings about data loss appear as `-- WARNING:` comments at the top.
5. `uncutsql apply <database>` on each database.
6. Commit the schema, the new migration and `uncutsql.lock.json` together.

If nothing changed, `generate` prints `No schema changes.` and writes nothing (for a data-only
change, use a [draft](#drafts-and-data-migrations)). If the database
is current, `apply` prints `Database is up to date.`

Each migration runs in a transaction where the engine allows it (SQLite, PostgreSQL). If one
fails, it is rolled back and stays pending, while the migrations before it remain applied. Fix
the cause and run `apply` again. MySQL commits each DDL statement, so its driver records
progress and resumes at the failed statement; see the
[MySQL driver](../mysql-driver/README.md#when-a-migration-fails).

### Waiting for the migration lock

With PostgreSQL, MySQL, MariaDB and DuckDB, `apply`, `up` and `down` wait until the migration lock
is released, then continue: a second `apply` finds the first one's migrations applied. The command
says once, on stderr, what it is waiting for (the driver's message, which names the database),
followed by `Nothing is applied while waiting; press Ctrl-C to stop.`

| Engine     | The command waits for                                                                 |
| ---------- | ------------------------------------------------------------------------------------- |
| PostgreSQL | Another `uncutsql` run on the database, or a statement of an interrupted run.         |
| MySQL      | Another `uncutsql` run on the database, or a statement of an interrupted run.         |
| MariaDB    | Another `uncutsql` run on the database, or a statement of an interrupted run.         |
| DuckDB     | Any process that holds the database file, an application that keeps it open included. |

The wait has no time limit. To stop it, press Ctrl-C; to bound a run, use your CI job's timeout.
PostgreSQL's `lock_timeout` and MySQL's and MariaDB's `lock_wait_timeout` do not bound this wait,
only the waits for table locks. `adopt` does not wait without limit: PostgreSQL's fails after
your `lock_timeout`, MySQL's after your `lock_wait_timeout`, or either after five seconds.

## Confirm external objects

[`DECLARE EXTERNAL`](../postgresql/README.md#objects-that-another-tool-owns) states what another
tool owns, and UncutSQL cannot check it against your database. When a migration would write a new
or changed external into `uncutsql.lock.json`, `generate` writes nothing and lists them:

```text
New or changed externals need confirmation before they are written to the lock:
  new table auth.users
Check that they match the database, then run generate with --confirm-externals.
```

Confirm with `uncutsql generate --confirm-externals`, or answer the question that
`generate --interactive` asks (the default is no). Externals already in the lock and removed
externals need no confirmation. Editing only externals writes no migration and asks nothing; the
confirmation comes with the next migration. Decision-file writing options ask nothing.

## Review removals and renames

When a table or column present in the last migration is missing from your schema, UncutSQL
does not guess whether you removed it or renamed it. `generate` stops until each case has an
answer:

| Answer                                    | Effect                                                                                                      |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `{ "action": "drop_if_empty" }`           | Drop the table only if it has no rows, or the column only if every value is NULL.                           |
| `{ "action": "drop" }`                    | Drop it even if it contains data.                                                                           |
| `{ "action": "rename", "target": "new" }` | It was renamed: keep the data. `target` must be one of the listed `candidates`.                             |
| `{ "action": "migrate" }`                 | The data moves to a new shape: you carry it in the draft. See [Migrate](#migrate-expand-fill-and-contract). |

A virtual table's question lists the answers it accepts in `answers`. They can include two more:
`{ "action": "copy" }` (the migration copies the rows into the recreated table) and
`{ "action": "rebuild" }` (the index is rebuilt from its external content source).

Enum types have questions too:

- a removed type, when its namespace has added types: drop it, or rename it to one of them;
- every removed value: `drop` is refused, because PostgreSQL cannot remove a label. `migrate`
  rebuilds the enum type (see the [PostgreSQL README](../postgresql/README.md)), or rename it to an
  added value of the same type when there is one.

Their answers are `drop` or `rename`, and `migrate` for a value; `drop_if_empty` does not apply.

PostgreSQL composite, range, base and shell types have questions too, in entries with a `type` (the
type's identity before the migration) and, for an attribute, an `attribute`:

- a removed type, when its schema has added types of the same kind: drop it, or rename it to one of
  them (`ALTER TYPE … RENAME TO`);
- a removed attribute of a kept composite type, when attributes were added too: drop it, or rename
  it to one of the added attributes (`ALTER TYPE … RENAME ATTRIBUTE`).

Their answers are `drop` or `rename`; `migrate` and `drop_if_empty` do not apply, because a type
holds no rows. Dropping an attribute of a type that a column uses also asks the `type_change_loss`
question of that column (see [Column type changes](#column-type-changes)); only `accept_loss` is
written for it, because no guard can check a dropped attribute.

**Interactively.** `uncutsql generate --interactive` asks each question in the terminal (arrow
keys and Enter). Choosing a table, enum or type rename can lead to questions about its columns, values or
attributes.

**With a decision file.** Better when someone else reviews the change:

```sh
uncutsql generate --write-decisions    # write the questions to uncutsql.decisions.json
# Edit each "resolution" from { "action": "pending" } to your answer.
uncutsql generate                      # reads the answers and writes the migration
```

After answering a table, enum or type rename, run `uncutsql generate --merge-decisions`: it keeps your
answers and adds the questions about the renamed table's columns or the renamed type's values or
attributes.
Run it again whenever you change the schema during the review. Comments you add to the file,
such as a note on a question you will come back to, stay next to the question they are written
beside; a comment inside a question that no longer applies goes away with it.
`--rewrite-decisions` starts over with every question pending, comments included. All three flags accept a file path, and `--decisions <file>` reads answers from a
specific file.

The answers are stored inside the generated migration, so the decision file is no longer
needed once the migration is written. A decision file that no longer matches the schema or
the last migration is refused rather than applied.

A decision file written by `generate` carries `"kind": "generate"`; `generate` and `migration` refuse
a file without it or of another kind.

### Column type changes

SQLite, PostgreSQL and MySQL ask for a decision when a supported type change can lose
information or fail to convert a value. When both risks apply, answer both questions. A conversion that always
succeeds without loss asks nothing.

| Kind                  | Question                                                                                                                       |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `type_change_loss`    | How should the migration handle values that would lose information when converting {column} from {sourceType} to {targetType}? |
| `type_change_failure` | How should the migration handle values that cannot convert when changing {column} from {sourceType} to {targetType}?           |

| Question           | `resolution`                       | Effect                                                                                                                                                            |
| ------------------ | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Conversion loss    | `{ "action": "accept_loss" }`      | Allow convertible values to lose information.                                                                                                                     |
| Conversion loss    | `{ "action": "guard" }`            | Abort if any convertible value would lose information.                                                                                                            |
| Conversion failure | `{ "action": "accept_failure" }`   | Abort if any value cannot convert.                                                                                                                                |
| Conversion failure | `{ "fallback": { "literal": 7 } }` | Replace each value that cannot convert with the given literal.                                                                                                    |
| Either             | `{ "action": "migrate" }`          | You carry the values in the draft, which `generate` writes. One `migrate` answers both questions of the column; see [Migrate](#migrate-expand-fill-and-contract). |

`generate` checks the fallback literal against the target type, `NOT NULL`, length limits and
any `CHECK` constraints it can evaluate for that literal. Convertible values still follow the
loss answer. For PostgreSQL `STORED` generated columns, `accept_failure` is the only answer to
the conversion failure question. SQLite refuses to retype a column that can hold BLOB values
to a column with TEXT affinity.

SQLite reports `CHECK constraint failed: type_change_failure: {column} has values that cannot convert to {targetType}`
or `CHECK constraint failed: type_change_loss: {column} would lose information converting to {targetType}`.
PostgreSQL reports SQLSTATE `23514` for the `__uncutsql_drop_guard_violation_check` constraint.
Its error detail includes `Failing row contains (type_change_failure: {column} count={count}, 1).`
or `Failing row contains (type_change_loss: {column} count={count}, 1).`

In the examples, run `generate --write-decisions` after changing the column declaration and
edit the `resolution` in each matching entry. The JSON excerpts show the fields to match and
edit. Keep the other fields that `generate` wrote.

#### SQLite

Change `t.v` from `INTEGER` to `REAL` in a non-STRICT table. These answers allow precision loss
and abort if a value cannot convert.

```json
[
  { "column": "v", "kind": "type_change_failure", "resolution": { "action": "accept_failure" } },
  { "column": "v", "kind": "type_change_loss", "resolution": { "action": "accept_loss" } }
]
```

The generated up migration checks convertibility before rebuilding the table.

```sql
CREATE TABLE "temp"."__uncutsql_type_change_guard" (violations INTEGER CONSTRAINT "type_change_failure: main.t.v has values that cannot convert to REAL" CHECK (violations = 0));
INSERT OR ROLLBACK INTO "temp"."__uncutsql_type_change_guard" SELECT count(*) FROM "main"."t" WHERE NOT (CASE typeof("v") WHEN 'text' THEN instr(CAST("v" AS TEXT), char(0)) = 0 AND CAST("v" AS NUMERIC) = CAST("v" AS TEXT) WHEN 'blob' THEN CAST(CAST("v" AS TEXT) AS BLOB) = +"v" AND instr(CAST("v" AS TEXT), char(0)) = 0 AND CAST("v" AS NUMERIC) = CAST("v" AS TEXT) ELSE 1 END);
DROP TABLE "temp"."__uncutsql_type_change_guard";
```

#### PostgreSQL

Change `t.v` from `numeric` to `integer` in the `public` schema. These answers abort if a
value cannot convert or would lose its fractional part.

```json
[
  { "column": "v", "kind": "type_change_failure", "resolution": { "action": "accept_failure" } },
  { "column": "v", "kind": "type_change_loss", "resolution": { "action": "guard" } }
]
```

The generated up migration checks both risks while holding a lock on the table.

```sql
LOCK TABLE public.t IN ACCESS EXCLUSIVE MODE;
CREATE TEMPORARY TABLE "__uncutsql_drop_guard" (reason text NOT NULL, violation integer NOT NULL CHECK (violation = 0)) ON COMMIT DROP;
INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'type_change_failure: public.t.v count=' || count(*), 1 FROM public.t WHERE v IS NOT NULL AND NOT (-2147483648.5 < v AND 2147483647.5 > v) HAVING count(*) > 0;
INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'type_change_loss: public.t.v count=' || count(*), 1 FROM public.t WHERE v IS NOT NULL AND CASE WHEN -2147483648.5 < v AND 2147483647.5 > v THEN trunc(v) <> v ELSE FALSE END HAVING count(*) > 0;
DROP TABLE pg_temp."__uncutsql_drop_guard";
```

#### MySQL

Change `t.v` from `DECIMAL(20, 2)` to `INT`, with the same answers as for PostgreSQL. The up
migration checks both risks with `CHECK` constraints before it changes anything:

```sql
ALTER TABLE t ADD CONSTRAINT __uncutsql_guard_1 CHECK (v > -2147483648.5 AND v < 2147483647.5);
ALTER TABLE t ADD CONSTRAINT __uncutsql_guard_2 CHECK ((CASE WHEN v > -2147483648.5 AND v < 2147483647.5 THEN ROUND(v, 0) = v ELSE TRUE END) IS NOT FALSE);
ALTER TABLE t DROP CHECK __uncutsql_guard_1, DROP CHECK __uncutsql_guard_2, MODIFY COLUMN v INT;
```

A failing check stops `apply` with
`type change: \`t\` has values that the conversion refuses or would alter (…). Nothing was applied`.
A fallback literal must be a value of the new type. One that the old type cannot hold is written by
adding the new column, filling it and dropping the old one; see the
[MySQL dialect](../mysql/README.md) for the exceptions.

`generate` refuses these MySQL changes and writes nothing:

- a change that can fail or lose on an `AUTO_INCREMENT` column, or on a foreign-key column with
  `ON DELETE SET NULL | SET DEFAULT` or `ON UPDATE CASCADE | SET NULL | SET DEFAULT`;
- conversions that read the session: `TIMESTAMP` to or from another type, and `TIME` to `DATE` or
  `DATETIME`;
- numbers to or from `ENUM` or `SET`, and dates and times to or from numbers or `YEAR`;
- anything but text to or from `ENUM`, `SET` or `JSON`, and anything but text or binary to or
  from the binary and blob types;
- binary to text, unless the text column is declared `latin1`.

For a refused change, add a column of the new type, fill it with an `UPDATE` in a
[draft](#write-a-draft), then drop the old one. See the
[MySQL dialect](../mysql/README.md#how-migrations-are-generated) for the details.

## Drafts and data migrations

A **draft** is a migration you edit before it joins the history: to add data statements (a seed, a
backfill, a cleanup) or to change the SQL that `generate` wrote.

```sh
uncutsql generate --draft    # writes draft.up.sql and draft.down.sql in the migrations directory
# Edit both files.
uncutsql finalize            # checks them and publishes the next numbered migration
```

When another migration lands first, see [Stale drafts](#stale-drafts) for a draft and
[Rebase migrations](#rebase-migrations) for published ones.

On PostgreSQL, SQLite and MySQL, the values your statements write are checked to fit their columns. These
are refused when the migration is generated (`finalize`, `generate` and `rebase`):

- a value that can never fit, such as an over-long PostgreSQL string;
- on SQLite, a literal the column would store differently, such as `'0012'` in an `INTEGER` column;
- a value that the engine may alter without a trace, such as a SQLite `TEXT` column copied into a
  `NUMERIC` one, a PostgreSQL `varchar(255)` into a `varchar(50)`, or a MySQL `DECIMAL(10, 2)`
  into a `DECIMAL(10, 0)`, which MySQL rounds. Write the conversion with `CAST` to the column's
  type to accept it.

A dialect that cannot judge such a write refuses it. The statements that `generate` writes get the
first two checks too, on D1 and libSQL as well: a table rebuild whose copy fills a new
`INTEGER DEFAULT '0012'` column is refused.

No guard is added to your statements. A value the engine rejects fails when the migration is applied,
and a SQLite table without `STRICT` keeps a value it cannot convert, such as `'12abc'` in an `INTEGER`
column, as it is. A select or update that writes only `NULL` into a `NOT NULL` column is not refused:
it succeeds only if it writes no row, as the cost preview says.

**The carried check is a presence check.** `finalize` proves that the old column is read into a
surviving column. It does not prove that the values are right or that nothing is lost.

### Write a draft

`generate --draft` writes the same SQL that `generate` would, without updating the lock. When the
schema did not change, it writes an empty draft (`BEGIN;` and `COMMIT;`) for a data-only
migration: write your statements between the two.

While a draft exists, `generate` refuses to run: finalize or discard it first. `uncutsql discard`
removes `draft.up.sql`, `draft.down.sql` and `draft.decisions.json`.

A draft cannot add or change [external objects](#confirm-external-objects): generate that change
without `--draft` first.

### Data statements

SQLite, libSQL, PostgreSQL and MySQL accept `INSERT`, `UPDATE` and `DELETE`, and PostgreSQL and
MySQL also `TRUNCATE`. The accepted forms are listed in the [SQLite](../sqlite/README.md),
[PostgreSQL](../postgresql/README.md) and [MySQL](../mysql/README.md) dialect READMEs; `RETURNING`, `WITH`, `MERGE` and
PostgreSQL `DO` blocks are not supported yet. Statements go between `BEGIN` and `COMMIT`, and every
table and column they name must exist at that point.

D1, DuckDB and MariaDB do not support data statements yet: `finalize` refuses a draft that holds
one, generated ones included, `generate --draft` needs a schema change, and `generate` refuses a
`migrate` answer. MySQL takes `migrate`, with the [differences below](#migrate-expand-fill-and-contract).

### Migrate: expand, fill and contract

Answer `migrate` when the data must move rather than go: a removed table or column, a column
retyped (either type-change question), or a removed enum value. `generate` then writes the draft
pair, as with `--draft`, and prints one line per subject, such as `main.users.full_name (removed, migrate)`
(`public.users.full_name` in PostgreSQL),
then the `finalize` hint. The up file has three parts, in one transaction on PostgreSQL and SQLite (see **MySQL** below):

1. **Expand** adds what the new schema needs: tables, types, sequences and columns. A new column is
   added relaxed (nullable, with no `CHECK` or foreign key; its default is kept).
2. **Fill** is the slot you write. It starts with `-- Fill: write the data step here.`, then one
   comment per migrated object saying where its old values are. Write the statements that carry the
   data: an `UPDATE` that sets new columns from old ones, or an `INSERT … SELECT` into a new table.
   The comments are guidance, not markers. An empty fill is refused.
3. **Contract** adds the restrictions (`NOT NULL`, `CHECK`, keys, indexes) and drops the old objects.
   An unfilled `NOT NULL` column fails here, and the migration rolls back.

For example, `people.age` is retyped from text, and the new schema reuses its name. The fill reads
the old column under its temporary name:

```sql
-- Fill: write the data step here.
-- main.people.__uncutsql_old_age still holds the old values.
UPDATE people SET age = CAST(replace(__uncutsql_old_age, ' years', '') AS INTEGER);
```

Subjects are qualified with their schema: PostgreSQL writes `public.` where SQLite writes `main.`.
A removed table is written `table main.<name>`. An object renamed away is named by its temporary
name, `__uncutsql_old_<name>`.

**Temporary names.** When the new schema reuses the name of a migrated table, column or enum type,
expand renames the old object to `__uncutsql_old_<name>`, and the fill reads it. A removed column
whose name the new schema does not reuse keeps its name until contract. `generate` refuses a
temporary name that already exists (`TemporaryNameCollision`, `rename or drop its object first`).
In PostgreSQL it also refuses a name longer than 63 bytes (`TemporaryNameTooLong`): with the 15-byte
prefix, the object's name can be at most 48 bytes. Rename the object in an earlier migration.

**Column reuse is your plan, not an expand/fill/contract.** To rename `full_name` to `first_name`
and update it in place, answer the rename: the rename covers the drop. Write the in-place `UPDATE`
in the draft yourself. `finalize` asks its overwrite question like any other.

**MySQL.** The same three parts, without a single transaction. The statements of expand and contract
commit one by one, and other sessions see the relaxed schema during the run. The fill's `INSERT`,
`UPDATE` and `DELETE` statements run as one group, which commits or rolls back as a whole. A failed
contract statement leaves expand and the fill committed; the next `apply` (or `down`) resumes at
it, forward only, without running the fill again. New columns go to their final position with
`AFTER`, and subjects are written `[database.]table.column`. A view that reads a changed table is
dropped before the fill; a new or re-created view is created before the fill when its name is free
and contract changes nothing it reads, and after it otherwise.

- Names are limited to 64 characters, so a migrated column or table whose name is reused can have at
  most 49, fewer when the server derives constraint names from the table's.
- An `AUTO_INCREMENT` column that the fill writes is made `NOT NULL` first, so an unfilled row fails
  instead of being numbered.
- MySQL cannot copy an `AUTO_INCREMENT` counter. A table that a down re-creates, and a column that
  is added again, get a warning: the counter restarts after its highest value, and a value that a
  deleted row had may be used again.
- A removed table answered `migrate` cannot be filled yet: reading it takes `INSERT … SELECT`, so
  `finalize` refuses the draft.

**PostgreSQL column position.** A column retyped by `migrate`, or re-added by an enum rebuild, keeps
its declared position. When it is not the last column, the table's tail is re-created: the columns
after it are copied and added back in order, and their indexes, constraints and views are re-created
with them. This rewrites the whole table under an exclusive lock held until the migration commits.
A column that is already last adds nothing. The down file restores the parent's order the same
way. When a table reaches 1400 column numbers, the file gets a `-- WARNING:` line
(`ColumnNumberLimit`): PostgreSQL never reuses the number of a dropped column and stops at 1600, so
the table then needs a full rebuild, started on purpose.

### Finalize

`uncutsql finalize [migrations]` reads the draft and the migration history, and needs no database.
It reads your schema files only to regenerate a [stale draft](#stale-drafts). It stops at the first failure:

- both draft files exist;
- the `-- uncutsql-chain` and `-- uncutsql-decisions` comment lines are well placed: leave them as
  `generate` wrote them;
- the draft's parent is the latest migration (see [Stale drafts](#stale-drafts));
- every statement is understood and can run in the migration's transaction;
- the up file reaches the schema that the draft was generated for, so you can change how it gets
  there but not where it ends;
- the down file returns to the previous schema, unless it is the
  `-- uncutsql-down unavailable: <reason>` line;
- neither file [loses data unnoticed](#data-that-a-file-destroys), or writes a value that
  [`finalize` refuses to store](#drafts-and-data-migrations);
- every [question](#questions-about-data-statements) is answered.

It then renames the pair to the next number (the latest migration plus one), records your answers
in the files, updates the lock, removes the draft files and prints the
[cost preview](#cost-preview).

### Cost preview

`finalize`, and `generate` when it writes a migration rather than a draft, print what the up file
may cost on a database that holds data:

```text
Cost preview of 000002.up.sql:
  statement 2: ACCESS EXCLUSIVE lock: reads and writes of public.person wait until commit, through statement 3
  statement 3: may update every row of public.person
  statement 3: fires trigger seen on public.person
  statement 5: scans public.person to check NOT NULL
```

It lists table rewrites, rows possibly written, validation scans, index builds, locks held until
commit and triggers that fire, with the number of the statement in the file. It gives shapes, not
numbers: UncutSQL has no statistics about your data. It is information and never fails a command.
Nothing is printed when there is no item, and MariaDB and DuckDB print none. MySQL locks end with
their statement, not at commit: the preview then says `wait until the statement ends`.

### Data that a file destroys

In each file, a statement that drops a table or column, or changes a column's type in a way that can
lose values, needs one of:

- an answer on the file's `-- uncutsql-decisions` line (drop, accept, guard or rename);
- an earlier guard in the file, such as those `generate` writes;
- earlier statements that carry the old data into a column or row that is still there at the end of
  the file (`UPDATE … SET`, `INSERT … SELECT`). Writing it only into a column that the file drops
  later, or reading it only in a `WHERE`, does not count.

Generated columns need none of these. Otherwise `finalize` names the statement, for example
`draft.up.sql: statement 4 drops public.users.full_name (answered migrate), but no surviving
column's content reads it: write the fill, or answer drop`. A draft written for a `migrate`
answer is therefore refused until you fill it. This only checks that the data is carried, not that
nothing is lost.

A column that the schema change keeps must also end up with its own values (or their conversion to
the new type). A data statement that changes them gets a
[question](#questions-about-data-statements); a structure statement that does, such as
`ALTER COLUMN … TYPE … USING` with another expression, is refused.

To change an up answer, `discard` the draft and generate again. To accept a loss in the down file,
answer it on the decisions line that is its first line (add the line if there is none). Each entry
has an `id`, the `table`, the `column` (left out for a table) and the `resolution`; SQLite names the
table `{"catalog":"main","name":"users"}`:

```sql
-- uncutsql-decisions: {"decisions":[{"id":"[\"[null,\\\"public\\\",\\\"users\\\"]\",\"slug\"]","table":{"schema":"public","name":"users"},"column":"slug","resolution":{"action":"drop"}}],"version":1}
```

`finalize` refuses an entry with a missing, unknown or repeated `id`, another `table`, `column` or
`kind` than the `id` stands for, or an answer that does not apply. For a missing or unknown `id` it
lists the valid ones with what they stand for, so you can copy it from the message. The ids follow
the renames answered for the up file.

### Questions about data statements

`finalize` asks before a statement of either file destroys data: every `DELETE` and `TRUNCATE`,
and every `UPDATE`, `ON CONFLICT DO UPDATE` or `INSERT OR REPLACE` that overwrites values. Writes
into a table that holds no rows yet are not asked about, nor is the first write to a column that the
migration creates (unless the migration inserted into its table before), nor is a plain `INSERT`.
In SQLite, D1, libSQL and PostgreSQL, neither is a fill: an `UPDATE` of a column whose `WHERE`
can only be true when the column `IS NULL` or equals its constant default, as in `c IS NULL AND …`
or `c IS NULL OR c = 0` for a column `c` with default `0`. The default
test asks anyway on a column with a collation that may equate different values and, in PostgreSQL,
unless the value is written as the column type prints it (`1.50` for `numeric(6, 2)`); arrays,
`jsonb`, time zone types, intervals and extension types always ask. Such an `UPDATE` of a column that the schema change keeps is still asked about as a change of that column's content (first item of the list below).

It also asks about:

- a statement that changes the content of a column that the schema change keeps;
- an `UPDATE … FROM`, which may update a row from more than one source row. SQLite, D1, libSQL and
  PostgreSQL do not ask when the `FROM` is one table and the `WHERE` equates its primary key or unique
  columns (not `DEFERRABLE`) with the updated row, without a type or collation conversion of those
  columns;
- an `INSERT … SELECT` that copies only some rows (a `WHERE`), may copy a row more than once (a
  join), or selects rows in a way UncutSQL does not model (`DISTINCT`, `GROUP BY`, `ON CONFLICT`).

UncutSQL asks when it cannot prove that values are unchanged. This includes any `INSERT` with
`ON CONFLICT` into a table that has rows and, in SQLite, the copy of a table rebuild that you write
yourself. A statement has one question, listing everything it does. The only answer is to accept;
otherwise edit the draft.

Answer with `finalize --interactive`, or with the decision file `draft.decisions.json`, kept beside
the draft:

```sh
uncutsql finalize --write-decisions    # lists every question in draft.decisions.json
# Change each { "action": "pending" } you accept to { "action": "accept" }.
uncutsql finalize
```

`--write-decisions`, `--merge-decisions` (keeps your answers after you edit the draft) and
`--rewrite-decisions` (starts over) write the file and finalize nothing. `--decisions <file>` reads
another file. Answers are tied to the statement, not its position: whitespace, comments and moving
it keep them, while editing it asks again. The file has `"kind": "finalize"`; `generate` refuses it.

### Down files

Edit `draft.down.sql` like the up file. It is not derived from your data statements: write what
undoes them, if anything can. Its data statements get the same questions, and dropping what the up
added is [checked](#data-that-a-file-destroys) like any other drop. [`check`](#commands) and the
[VS Code extension](../../apps/vscode/README.md) check a down file against the schema after its up.

For a draft with a `migrate` answer, the down file brings back what the up removed, empty, and
converts retyped columns back (or is unavailable when that cannot be written); it never restores
values. A column converted back needs its own fill, and a re-created `NOT NULL` column without a
default makes `down` fail on a table with rows unless you fill it. `generate` pre-fills its [decisions line](#data-that-a-file-destroys): `drop_if_empty` for the tables
and columns that the up added, matching the guards in the file, and `migrate` for retypes. To accept
a loss instead, set the entry to `drop` (or `accept_loss` for a retype) and remove its guard or fill.

### Drafts and other commands

`apply`, `up` and `verify` fail while a draft exists, so that a committed backfill is not mistaken
for a shipped one. `--ignore-draft` skips the draft; it never runs it. Use the flag on branch
pipelines and leave it off on your main branch. `down`, `adopt`, `compact` and `rebase` ignore
drafts.

### Stale drafts

A draft is stale when another migration was published after it was generated. `finalize` moves it
onto the latest migration when it has no data statements: no `INSERT`, `UPDATE`, `DELETE` or
`TRUNCATE` in up or down, generated ones included. A generated down file that drops a table or column
has some in its guard.

Otherwise, on SQLite, PostgreSQL and MySQL with a `schema` path in the configuration, `finalize`
regenerates the draft from the latest migration to your schema files, with the answers of the draft's
decisions line, and carries the data statements you wrote, as
[rebase's `regenerate`](#rebase-decisions) does. Other edits of the draft are not kept, and the
finalized migration is the regenerated one. `finalize` writes nothing and keeps the draft when:

- a structural question has no answer on the decisions line, or an answer no longer applies;
- a carried statement writes or reads what a newer migration's data statement wrote;
- a carried statement no longer applies, or would get other refusals or questions than before (on
  SQLite this includes a draft that rebuilds a table after your statements, as a `migrate` answer
  does);
- the latest migration already matches your schema files and there is nothing to carry.

Then run `uncutsql discard` and `generate --draft`, and copy your statements over. Without a
`schema` path, and on the other dialects, `finalize` stops on a stale draft with data statements.

## External objects at `apply` and `down`

When `uncutsql.lock.json` declares external objects, `apply`/`up` and `down` need a dialect
(`--dialect` or configuration). From the SQL of the migrations, they find the externals, columns,
keys and functions that each pending migration, or the down script being run, relies on. The
[PostgreSQL driver](../postgresql-driver/README.md) checks them against the database before
anything runs. If one is incompatible, nothing is applied or rolled back, and the report names the
migrations that need it:

```text
External objects are not compatible with the migrations to apply; nothing was applied:
  table auth.profiles column email is text, declared character varying(255): needed by migrations 4, 6
Migrations relying on each external (change one before the first or after the last):
  table auth.profiles: 4–6
```

A migration with a statement that is not supported yet, that UncutSQL cannot read, or that cannot
apply (for example a use of an external that the lock no longer declares) gives a warning with the
file and the reason. That migration and the later ones are then treated as needing every external
of the lock; so is a down script after such a file, or one with such a statement.

## Roll back a migration

```sh
uncutsql down app.sqlite
uncutsql down postgresql://app@db.example.com/app
```

`down` undoes the most recently applied migration using the down file of its pair,
`NNNNNN.down.sql`. Run it again to go back further. The down file can be read and reviewed, but
do not edit it once published (edit a [draft](#down-files) instead): it is part of the pair's checksum, so `apply`, `down` and `verify`
report a changed down file as they report a changed up file.

- A renamed table or column is renamed back, with its data.
- Rolling back an added table requires that table to be empty, and an added column requires
  every value to be NULL. Otherwise nothing changes.
- A migration that dropped a table or a column, or changed a column type, cannot be rolled back.
  Its down file holds `-- uncutsql-down unavailable: <reason>`, and `down` stops with that reason.

## Rebase migrations

`uncutsql rebase --onto <directory>` moves this branch's migrations on top of another chain, such
as `main`, when both branches generated the same migration numbers. It replays the branch's SQL
statements on the target chain. On success it renumbers the migrations, rewrites their headers and
updates `uncutsql.lock.json`. Only use it for migrations that no shared database has applied; see
[Shared databases](#shared-databases).

Options:

- `--onto <directory>` (required): the target's migrations directory, with its
  `uncutsql.lock.json`. Rebase reads its files and never runs Git.
- `[schema]` and `[migrations]`: as for other commands. The schema must already include the
  target's schema changes.
- `--interactive`: answer each failure and confirm new externals in the terminal. It cannot be
  combined with the decision-file options, and the schema must be a file or directory, not `-`.
- `--decisions <file>`: apply answers from a reviewed decision file.
- `--write-decisions`, `--merge-decisions`, `--rewrite-decisions` `[file]`: write the decision file
  (default `uncutsql.rebase.json` in the project directory). They stop before rebasing.
- `--confirm-externals`: confirm new or changed externals without prompting.

Rebase stops with a nonzero exit when a statement no longer applies, or the final check fails, and
no answer is given.

### Rebase decisions

A statement that no longer applies on the target, for example one that changes a column the
target renamed, gets a decision with an id `<sha256>/<statement>`. The table below applies to
statement decisions. Its answer is one of:

| Answer                                      | Effect                                                                           |
| ------------------------------------------- | -------------------------------------------------------------------------------- |
| `{ "action": "pending" }`                   | Unanswered. Rebase stops.                                                        |
| `{ "action": "skip" }`                      | Drop the statement from the migration.                                           |
| `{ "action": "retarget", "target": "new" }` | Apply the statement to the renamed object.                                       |
| `{ "action": "regenerate" }`                | Replace this migration and the ones after it with one generated from the schema. |

After choosing `regenerate`, run `--merge-decisions` to get the questions about the generated
migration, then answer them. Rebase proposes no answers.

`skip` and `retarget` are not supported yet for MariaDB and DuckDB. There, only `regenerate`
is offered, and a decision file with `skip` or `retarget` stops rebase.

A branch migration that rebase keeps is checked in place: a data statement you wrote in its up or down
file gets the `Concurrent` and `Analysis` decisions below, where `skip` removes it from the file and
`retarget` edits it. Generated statements are not asked about. After a decision, rebase writes nothing
if the migration then fails a check of finalize that it passed before, or gains a finalize question
without a recorded answer. On MariaDB and DuckDB, rebase stops on a kept migration whose up
file holds data statements: `skip` them first.

On SQLite, PostgreSQL and MySQL, `regenerate` carries the data statements you wrote in the migrations it
replaces. Generated ones (table copies, guards) are written afresh. The new migration is split into
expand and contract, with your statements between them: up statements in migration order, down
statements in reverse order. A `Carried statement` line lists each one. Finalize answers are kept
for unchanged statements.

Rebase writes nothing when the new migration fails [finalize's checks](#finalize), a
carried statement needs an answer it does not have, or a carried statement no longer applies. A down
file that cannot be generated is recorded as unavailable and carries nothing.

A carried statement that writes or reads what a data statement of the target wrote since the fork
gets a `Concurrent` decision, one per statement of an up or down file. Its answer is one of:

| Answer                    | Effect                                                                                      |
| ------------------------- | ------------------------------------------------------------------------------------------- |
| `{ "action": "pending" }` | Unanswered. Rebase stops.                                                                   |
| `{ "action": "keep" }`    | Carry the statement as is. It runs after the target's statements.                           |
| `{ "action": "skip" }`    | Drop it from the new migration. Rebase still stops if values would then be lost unanswered. |

A carried statement that edits a step the new migration generates too (a SQLite rebuild copy, a
PostgreSQL `ALTER COLUMN … TYPE … USING`, a MySQL `MODIFY`), or that writes what a generated statement writes, gets an
`Overlap` decision. Its answer is one of:

| Answer                             | Effect                                                                          |
| ---------------------------------- | ------------------------------------------------------------------------------- |
| `{ "action": "pending" }`          | Unanswered. Rebase stops.                                                       |
| `{ "action": "keep_carried" }`     | Use your statement instead of the generated one. Finalize's checks still apply. |
| `{ "action": "keep_regenerated" }` | Drop your statement. Re-apply your edits by hand if you still need them.        |

An edited step is only ever used in the place of the same generated step: when the new migration no
longer rebuilds the table or converts the column, rebase stops and names the statement.
A PostgreSQL conversion of your own passes finalize's checks only when the column's type change is
answered `migrate`. `keep_carried` then uses your conversion instead of the generated expand, fill
and contract of that column, and the down file converts it back directly, with guards that abort when
a value cannot convert or would lose information. A conversion you wrote in the down file is refused
unless it is that same conversion: answer `keep_regenerated` for it. Rebase stops without asking when
the new migration also changes something else on that table, or any view: rewrite the conversion as a
fill.
On MySQL the same holds for a `MODIFY` of your own that replaces the expand and contract of a
`migrate` answer; the down file converts the column back with the generated, guarded `MODIFY`.

A carried data statement that finalize would judge differently than over its original schema (other
refusals or questions), or that no longer applies, gets an `Analysis` decision. Its message lists
what was added and removed. Its answer is one of:

| Answer                                      | Effect                                                                                              |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `{ "action": "pending" }`                   | Unanswered. Rebase stops.                                                                           |
| `{ "action": "keep" }`                      | Carry the statement as is. Rebase still stops on a refusal, or on a question without a kept answer. |
| `{ "action": "skip" }`                      | Drop it from the new migration. Rebase still stops if values would then be lost unanswered.         |
| `{ "action": "retarget", "target": "<n>" }` | Use the name `<n>` instead. Only for an `Undeclared…` finding; the edited statement has to apply.   |

A column the statement reads or writes that has another type is a finding too. Authored column
conversions get no `Analysis` decision.

For the migrations that `regenerate` replaces, `Concurrent`, `Overlap` and `Analysis` decisions appear
once its migration questions are answered: run `--merge-decisions` to get them.

On the other dialects, `regenerate` over a migration holding data statements is refused: `skip` its
statements first to drop them knowingly.

A branch migration that does not parse gets a decision with an id `<sha256>/parse`. Its answer is
`{ "action": "pending" }` or `{ "action": "regenerate" }` only.

When the replayed chain differs from the schema sources, rebase records a decision with id `final`
and lists the differences in its message. Its answer is one of:

| Answer                                                | Effect                                                                                                   |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `{ "action": "pending" }`                             | Unanswered. Rebase stops.                                                                                |
| `{ "action": "regenerate", "from": "000006.up.sql" }` | Replace the branch migration named by `from`, and the ones after it, with one generated from the schema. |

`from` is the up file name, as rebase lists it (for example `000006.up.sql`), of the first branch
migration to replace.

After `skip` or `retarget` in an up file, the migration's down file is replaced by
`-- uncutsql-down unavailable: rebase edited statements <n, …> of the up SQL.` That migration can
no longer be rolled back. A `skip` or `retarget` in a down file edits only that statement. A kept
migration otherwise keeps its down file byte for byte.

### Git recipe

To rebase a branch onto `main` with Git, run these steps during the merge of `main`, before it is
committed:

```sh
git worktree add --detach ../target main    # materialize the target
git merge main                              # resolve the schema files
git rm -r -q migrations && git checkout HEAD -- migrations   # keep the branch's migrations
uncutsql rebase --onto ../target/migrations
git add migrations
```

### Shared databases

Rebase is for migrations that no shared database has applied. Rebase does not check for this. A
database that applied the old branch migrations must be rolled back first (`uncutsql down` with the
old files) or reset. Applying the rebased chain to such a database fails on the parent hash check.

## Start from an existing database

You can bring a database that already exists under UncutSQL.

```sh
# SQLite
uncutsql extract app.sqlite schema/        # one *.uncut.sql file per table and view
uncutsql generate schema/ migrations       # migration 1 recreates that schema
uncutsql adopt app.sqlite 1 migrations     # record migration 1 as already applied

# PostgreSQL
uncutsql extract postgresql://app@db.example.com/app schema/
uncutsql generate schema/ migrations
uncutsql adopt postgresql://app@db.example.com/app 1 migrations

# MySQL
uncutsql extract mysql://app@db.example.com/app schema/
uncutsql generate schema/ migrations
uncutsql adopt mysql://app@db.example.com/app 1 migrations
```

If the extracted schema declares external objects, the first `generate` needs
[`--confirm-externals`](#confirm-external-objects), and `extract` says so (with a `dialect`
configured).

`extract` writes each table with its indexes and triggers in a file of its own. For PostgreSQL,
partitioned-table indexes, views and late functions have files of their own too. Use a file name such as
`schema.sql` to get a single file, or `-` to print it; its parts are in load order, so it reads
back as one document. It reads declarations only, never rows.

If a driver cannot extract some objects, `extract` writes nothing, lists them and exits with
status 1:

```text
Cannot extract 2 objects:
unsupported partitioned table public.events
dependent table public.event_tags (depends on partitioned table public.events)
Run again with --allow-omissions to write the schema without them.
```

Each line is `<category> <kind> <name>`, with an optional reason in parentheses. `unsupported`
objects cannot be represented, `unmanaged` objects are not managed by UncutSQL, and `dependent`
objects depend on an omitted one. With `uncutsql extract <database> [destination]
--allow-omissions`, the schema is written without them, the list goes to stderr and the exit status
is 0. When the configuration sets [`managedSchemas`](#managed-schemas), the driver receives that
list as the scope to extract; dialects that do not support the key refuse it. The SQLite, libSQL and
D1 drivers omit nothing.

If you already have migrations and the database corresponds to migration N, run
`uncutsql adopt <database> N`. Adoption replays migrations 1 to N (in memory for SQLite, in a
replay database for PostgreSQL and MySQL) and compares the result with the live schema. It records them only
if they match, and changes nothing otherwise. It checks structure only. If migrations 1 to N hold
authored data statements (such as a seed `INSERT`, a `migrate` fill or the seed rows of a compacted
baseline), adopt refuses and lists them: it cannot prove the database already holds their effects.
Confirm that with `uncutsql adopt <database> N --confirm-data`. Statements that only carry out the
schema change, such as the row copy of a SQLite table rebuild and its guards, do not count. With the
MariaDB and DuckDB dialects, every `INSERT`, `UPDATE`, `DELETE` and `TRUNCATE` counts.

The MariaDB and DuckDB drivers do not support `extract`, `adopt` or `compact` yet, and the D1
driver does not support `compact`.

### PostgreSQL

After `adopt`, `apply` continues at the next migration. The managed schemas are extracted, or
`public` alone without [`managedSchemas`](#managed-schemas). A directory destination gets these
files, without the empty ones:

| File                                            | Content                                                                                                                                                                 |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0-schemas.uncut.sql`                           | Schemas with their owners, privileges and comments                                                                                                                      |
| `1-collations.uncut.sql`                        | Collations                                                                                                                                                              |
| `1-extensions.uncut.sql`                        | Extensions                                                                                                                                                              |
| `2-types.uncut.sql`                             | Enum, composite, range and shell types, and domains                                                                                                                     |
| `3-externals.uncut.sql`                         | `DECLARE EXTERNAL` for the objects of other schemas, the roles and the tablespaces that you use                                                                         |
| `4-sequences.uncut.sql`                         | Standalone sequences                                                                                                                                                    |
| `5-functions.uncut.sql`                         | Functions, procedures and aggregates, and the objects loaded with them (languages, foreign data wrappers and servers, event triggers, …)                                |
| `6-tables/<schema>/<table>.uncut.sql`           | One table with its indexes, triggers, comments and sequences                                                                                                            |
| `7-partition-indexes/<schema>/<root>.uncut.sql` | The `late` and `only` indexes of a partitioned table, their comments and the `ALTER INDEX … ATTACH PARTITION` statements, one per partition tree, after every partition |
| `8-views.uncut.sql`                             | Views and materialized views, with their triggers                                                                                                                       |
| `9-late-functions.uncut.sql`                    | Functions whose `RETURN` body reads a table or view                                                                                                                     |
| `9-subscriptions.uncut.sql`                     | Subscriptions, after every other object                                                                                                                                 |
| `99-default-privileges.uncut.sql`               | `ALTER DEFAULT PRIVILEGES`, last because it affects only what is loaded after it                                                                                        |

An object's `OWNER TO`, `GRANT` and `REVOKE` are in the file of the object. A schema or table name
that is not a portable file name, or that differs from another only by case, becomes `~` and a hash
of the name. The
[PostgreSQL driver](../postgresql-driver/README.md#extract-an-existing-database) lists what is
extracted, ignored and reported.

PostgreSQL `adopt` replays the migrations in a separate database, never on yours, and records them
only if your managed schemas match migration N exactly. A difference is refused, object by object:

```text
Database differs from migration 1:
  missing index public.notes_project_idx
```

- **Replay database.** By default, a temporary database on the target's server, dropped
  afterwards; this needs `CREATEDB` or superuser. Otherwise pass `--replay-database <url>` with an
  empty database on a PostgreSQL 18 server, where your role has `CONNECT` and `CREATE` on the
  database and `CREATE` on its `public` schema. The replay server must provide the extensions your
  migrations use.
- **External schemas.** Schemas owned by other tools, such as Supabase's `auth`, stay out of
  `managedSchemas`. Declare what you use from them with
  [`DECLARE EXTERNAL`](../postgresql/README.md#objects-that-another-tool-owns) (`extract` writes
  these declarations). The replay creates empty stand-ins from them, and `adopt` checks that your
  database matches them.
- **Limit: managed services.** Temporary replay relies on your role having `CREATEDB`, which a
  managed service may not grant. Use `--replay-database` there.

The [PostgreSQL driver](../postgresql-driver/README.md#adopt-an-existing-database) lists what is
compared, ignored and refused, and the other limits.

### Walkthrough: adopt a PostgreSQL application

This walkthrough adopts the database of an application, then links its `public."User"` table to
Supabase Auth's `auth.users`. The names come from the
[Hoppscotch example](../../apps/demo/README.md#adopt-an-existing-postgresql-database-hoppscotch),
which runs the whole sequence on a real schema.

**1. Configure.** `managedSchemas` lists `public` only, so `auth` is never created, altered or
dropped.

```json
{
  "dialect": "@uncutsql/postgresql",
  "driver": "@uncutsql/postgresql-driver",
  "schema": "./schema",
  "migrations": "./migrations",
  "managedSchemas": ["public"],
  "mappers": {
    "app": {
      "plugin": "@uncutsql/typescript",
      "options": {
        "types": {
          "byKind": {
            "boolean": { "value": "boolean" },
            "date": { "value": "Date" },
            "decimal": { "value": "string" },
            "json": { "value": "string" },
            "timestamp": { "value": "Date" }
          }
        }
      }
    }
  },
  "generators": {
    "db": { "plugin": "@uncutsql/generator-kysely", "mapper": "app", "output": "./generated" }
  }
}
```

**2. Extract.**

```sh
uncutsql extract "$DATABASE_URL" schema
```

While nothing in `public` references `auth`, no file is written for it: `extract` only names it as
not extracted.

**3. Adopt.**

```sh
uncutsql generate                      # writes the 000001 pair in migrations/
uncutsql adopt "$DATABASE_URL" 1       # records it without running it
uncutsql apply "$DATABASE_URL"         # Database is up to date.
```

**4. Reference the external table.** Declare what you use from `auth.users` in a new file,
`schema/3-externals.uncut.sql`:

```sql
DECLARE EXTERNAL TABLE auth.users (
  id UUID NOT NULL,
  PRIMARY KEY (id)
);
```

In `schema/6-tables/public/user.uncut.sql`, add the column after the last existing one, with its
foreign key. PostgreSQL appends columns, so `generate` refuses a new column declared before
existing ones.

```sql
  "authUserId" UUID,
  CONSTRAINT "User_authUserId_fkey" FOREIGN KEY ("authUserId") REFERENCES auth.users (id),
```

**5. Migrate.**

```sh
uncutsql generate --confirm-externals  # writes the 000002 pair in migrations/
uncutsql apply "$DATABASE_URL"
```

`--confirm-externals` [confirms](#confirm-external-objects) the new declaration of `auth.users`.
It must exist in every database you apply this to. A later `extract` writes the declaration itself.

**6. Generate code.**

```sh
uncutsql codegen
```

- `types.byKind` chooses the TypeScript type of each kind of column. Match what your database
  driver returns.
- The generators do not accept a structured type for `json` columns. `"string"` assumes a driver
  that returns JSON as text.
- External tables get no generated types, and a foreign key to one adds no brand to its column.

### MySQL

The database of the URL and those of [`managedSchemas`](#managed-schemas) are extracted. A
directory destination gets one file per object, in a folder named after its database:

| File                                        | Content                                                  |
| ------------------------------------------- | -------------------------------------------------------- |
| `0-databases/<database>/database.uncut.sql` | A database of `managedSchemas`                           |
| `1-externals/<database>/<table>.uncut.sql`  | `DECLARE EXTERNAL TABLE` for a table of another database |
| `2-tables/<database>/<table>.uncut.sql`     | One table with its indexes and constraints               |
| `3-views/<database>/<view>.uncut.sql`       | One view                                                 |

The database of the URL has no `0-databases` file, and its objects are written unqualified. A name
that is not a portable file name, or that differs from another only by case, becomes `~` and a hash
of the name. MySQL stores a view in its own spelling, so migrations that wrote it otherwise differ
from the extracted file, and `generate` recreates the view.

The extracted files always name the character set and collation of tables and string columns.
Migrations that declare none therefore differ from them. When string columns differ this way,
`generate` on the extracted files stops with a `Generator bug` message and writes nothing. A
project whose migrations are generated from the extracted files has no such difference. The
[MySQL driver](../mysql-driver/README.md#extract-an-existing-database) lists what is extracted,
ignored and reported.

MySQL `adopt` replays the migrations in a temporary database on the target's server, which needs
`CREATE` and `DROP` there, and drops it afterwards. Pass `--replay-database <url>`, an empty
database on a MySQL 8.4 server, when your account cannot create one, or when the migrations create
databases (the replay then needs another server). The replayed structure is compared with the live
one: a table or view that differs is named, and a difference that only the server's catalog shows
is listed entry by entry. Rows are not compared. The
[MySQL driver](../mysql-driver/README.md#adopt-an-existing-database) lists what is refused.

## Compact old migrations

```sh
uncutsql compact 800                                                          # SQLite
uncutsql compact 800 --replay-database postgresql://app@db.example.com/scratch # PostgreSQL
uncutsql compact 800 --replay-database mysql://app@db.example.com/scratch      # MySQL
```

Replaces migrations 1 to 800 with the pair `baseline-000800.up.sql` and `baseline-000800.down.sql`.
Its down file holds `-- uncutsql-down unavailable: Compacted baseline.`, so the baseline cannot be
rolled back. The CLI asks for confirmation before deleting files; `--yes` confirms in a script.
Commit the baseline pair, the lock and the deletions together.

With SQLite, PostgreSQL and MySQL, the baseline keeps the rows that the compacted migrations leave when
replayed on an empty database: seed rows stay, while a backfill of existing rows has nothing to
write there.

PostgreSQL requires `--replay-database <url>`: an empty database on a PostgreSQL 18 server. The
[PostgreSQL driver](../postgresql-driver/README.md#compact-old-migrations) lists the privileges it
needs, what the baseline contains and what makes compaction fail.

MySQL requires `--replay-database <url>` too: an empty database on a MySQL 8.4 server, emptied
again afterwards. The [MySQL driver](../mysql-driver/README.md#compact-old-migrations) lists what
makes compaction fail and its limits.

Before you ship this change, bring every existing database to at least migration 800: a
database still inside the deleted range needs the old files to catch up. New databases apply
the baseline, and databases already past 800 continue as before. Rollback stops at the
baseline.

## Generate code

Code generation reads the schema files only. It needs a dialect, but no driver, database or
migration directory.

```json
{
  "dialect": "@uncutsql/sqlite",
  "schema": "./db/schema",
  "mappers": {
    "app": { "plugin": "@uncutsql/typescript" }
  },
  "generators": {
    "db": { "plugin": "@uncutsql/generator-kysely", "mapper": "app", "output": "./src/generated" },
    "models": {
      "plugin": "@uncutsql/generator-effect",
      "mapper": "app",
      "output": "./src/generated"
    },
    "schemas": {
      "plugin": "@uncutsql/generator-zod",
      "mapper": "app",
      "output": "./src/generated"
    }
  }
}
```

- A **mapper profile** decides how each SQL column maps to a TypeScript type. Its optional
  `options` are described in [@uncutsql/typescript](../typescript/README.md).
- A **generator** writes files into `output` from a mapper profile. Its optional `options` are
  described in each generator's README.

```sh
uncutsql codegen          # run every generator
uncutsql codegen db       # run one generator by name
uncutsql codegen --check  # compare without writing; exits 1 if a file is missing or stale
```

Each generated file starts with `// Generated by UncutSQL. Do not edit.` The CLI only
overwrites files that carry this line, and only writes files whose content changed. It does not
delete files that a generator no longer produces: remove those yourself.

The [code generation guide](../../docs/codegen.md) walks through Kysely, Effect SQL and Zod setups.

## Use in CI

```sh
uncutsql verify             # migrations are intact and lead to the lock's schema
uncutsql check              # schema files parse and hold no refused statement
uncutsql codegen --check    # generated code is up to date
```

Run `verify` after a rebase as well. It checks every migration file name, every link of the
chain and the lock, so it reports a missing file, a broken chain or an edit to a migration
that may already be applied. It fails while a [draft](#drafts-and-other-commands) exists, unless
you pass `--ignore-draft`.

### What `verify` replays

`verify` needs a dialect (`--dialect` or configuration). After the checks above, it reads the
SQL of the migrations in order, without a database, and compares the resulting schema with the
lock.

- A statement that cannot apply (for example, it changes a table that does not exist) fails
  `verify`, which names the file and the statement number. A resulting schema that differs from
  the lock fails it too, and the changes are listed.
- A migration with a statement that UncutSQL cannot read gives a
  warning with the file, the line and the last migration checked. That migration, the later ones
  and the comparison with the lock are then not checked. The warning alone does not fail
  `verify`.
- A statement that UncutSQL reads but does not support yet (for example,
  `CREATE TABLE … AS SELECT` in SQLite) gives a warning with the file and the statement number.
  The structure is checked up to that statement only; the later migrations and the comparison
  with the lock are not checked. The warning alone does not fail `verify`, but a statement that
  cannot apply before it still does.
- After [compaction](#compact-old-migrations), replay starts from the baseline file, followed by
  the later migrations.
- PostgreSQL: the `DECLARE EXTERNAL` declarations of your `schema` files are what the
  migrations may rely on. Keep a declaration, with every column, key and function the
  migrations use, as long as the history needs it: until `compact` removes the last migration
  using it, and while the baseline uses it. Without a `schema` setting there are none. Columns
  read by view queries are not checked yet.

## Migration files and the lock

`generate` writes into the migrations directory:

- `000001.up.sql` and `000001.down.sql`, `000002.up.sql` and `000002.down.sql`, …: one pair of
  plain SQL files per change. The up file holds the change; its leading `-- uncutsql-…` comments
  hold the link to the previous migration, the resulting schema digest and your recorded
  decisions. Leave them in place. The down file holds the SQL that undoes the change, or one
  `-- uncutsql-down unavailable: <reason>` line when it cannot be undone.
- `baseline-NNNNNN.up.sql` and `baseline-NNNNNN.down.sql`: the pair that
  [compaction](#compact-old-migrations) writes.
- `draft.up.sql`, `draft.down.sql` and `draft.decisions.json`: a
  [draft](#drafts-and-data-migrations), until `finalize` or `discard`.
- `uncutsql.lock.json`: the schema as of the latest migration. `generate` and `diff` compare
  your schema with it. It is managed by the CLI.

Each pair has one checksum covering both files. The lock, the next migration's header and the
database history record that checksum. A missing file, or a file without its partner, is an
error.

You can read and review the down file as you do the up file, but do not edit either file of a
numbered migration: its digest is part of the chain and the change will be
reported. To change a migration that has not been applied anywhere yet, revert the files and the
lock, adjust the schema and generate again.

The database keeps its own history in a `__uncutsql_migrations` table. Do not use that name
or other `__uncutsql_` names in your schema.

## Exit codes

| Code | Meaning                                                            |
| ---- | ------------------------------------------------------------------ |
| 0    | Success, including a diff that finds changes.                      |
| 1    | Invalid SQL, failed check, stale generated code or database error. |
| 2    | Invalid command usage.                                             |

## Programmatic use

The package also exports `defineConfig` and an API for running the same workflows from code,
including `generateCode`, which returns generated artifacts in memory. See
[DEVELOPMENT.md](DEVELOPMENT.md) for details.
