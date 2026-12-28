# @uncutsql/d1

> [!CAUTION]
> **Experimental.** Cloudflare D1 support is a proof of concept, not actively developed.
> UncutSQL focuses on SQLite and PostgreSQL; this package exists to check that the
> architecture holds beyond them. Its coverage is partial, it can lag behind or break between
> releases, and gaps are not prioritized. Do not rely on it for production databases. See
> [Experimental dialects](../../README.md#experimental-dialects).
>
> The CLI loads it only once your configuration accepts it with `"experimentalDialect": "d1"`. See
> [Experimental plugins](../../README.md#experimental-plugins).

The [Cloudflare D1](https://developers.cloudflare.com/d1/) dialect for
[UncutSQL](../../README.md). D1 runs SQLite, so this package reads the same schema files as
[@uncutsql/sqlite](../sqlite/README.md), and writes migrations in the form D1 accepts.

To apply those migrations, also install [@uncutsql/d1-driver](../d1-driver/README.md);
`npx uncutsql init` offers both packages.

## What you can write in a schema

Everything [@uncutsql/sqlite accepts](../sqlite/README.md#what-you-can-write-in-a-schema): the
parser, the formatter, the schema model, the editor support and the code generation facts are
SQLite's.

That is `CREATE TABLE`, `CREATE VIRTUAL TABLE`, `CREATE INDEX`, `CREATE VIEW` and `CREATE TRIGGER`;
their `DROP`;
`ALTER TABLE … RENAME TO` and `ADD [COLUMN]`; and `INSERT [OR ROLLBACK] INTO … SELECT`,
`UPDATE … SET`, `SELECT`, `BEGIN`, `BEGIN IMMEDIATE`, `COMMIT` and `PRAGMA foreign_keys`, which
change nothing in the schema. [SQLite's rules](../sqlite/README.md#what-you-can-write-in-a-schema)
apply. They include every statement `uncutsql generate` writes for D1: a migration's script, read
after the schema it starts from, gives the schema it targets. Other statements are not supported
yet.

**Virtual table modules.** D1 ships a subset of SQLite's extensions.
[Its documentation](https://developers.cloudflare.com/d1/sql-api/sql-statements/) names two virtual
table modules, `fts5` and `fts5vocab`. A migration that needs a module D1 does not have fails when
it is applied, and its batch is rolled back.

## How migrations are generated

Migrations are planned as in [@uncutsql/sqlite](../sqlite/README.md#how-migrations-are-generated),
with these differences, because D1 runs each migration as one batch that is its own transaction:

- **No envelope.** The script is its `-- WARNING:` lines and its statements, with no `BEGIN`,
  `COMMIT` or `PRAGMA foreign_keys`. The driver sends the migration as one atomic batch.
- **Scratch tables in `main`.** The checks that a drop guard or a rebuild runs use the tables
  `__uncutsql_drop_guard` and `__uncutsql_migration_guard` in `main`, dropped before the end of
  the script. A check that fails stops the batch with a `CHECK constraint failed` error.
- **Rebuilds keep foreign keys on.** D1 cannot disable foreign keys, so a table that is rebuilt
  is rebuilt together with every table that references it, directly or not: the new tables are
  created and filled parents first, the old ones dropped children first, then the new ones
  renamed. Rows and links are kept. A `-- WARNING:` line names each table whose rows are copied.
  Tables that reference each other in a cycle cannot be rebuilt this way: the migration is
  refused with `ForeignKeyCycle`.
- **No data statements.** Data statements in migrations are not supported yet: `finalize`
  refuses a draft that holds one, `generate --draft` needs a schema change, and `generate`
  refuses a `migrate` answer.

## Refused migrations

Generating a migration that D1 would reject fails with a `D1PlanError`, before anything reaches
D1. Each entry has a `code`, the `table` concerned, and a `message` that ends with its `remedy`:

| Code               | When                                                                              | Remedy                                            |
| ------------------ | --------------------------------------------------------------------------------- | ------------------------------------------------- |
| `ReservedName`     | A table, index, view or trigger of the new schema starts with `_cf_`, in any case | Rename the object                                 |
| `ColumnLimit`      | A table of the new schema has more than 100 columns                               | Split the table                                   |
| `StatementTooLong` | A statement of the migration is longer than 100,000 bytes in UTF-8                | Shorten the definition (view, trigger or `CHECK`) |

SQLite's own refusals, such as `ForeignKeyCycle`, `UnsupportedRowCopy` and
`UnsupportedTypeChange`, come unchanged as a `MigrationPlanError` of `@uncutsql/sqlite`. The
request time limit, the size of a copied row and functions that D1 does not allow can only be
seen when the migration runs.

## Use as a library

The package exports the `dialect` record, `lowerMigration`, `encodeMigration`, `D1PlanError`,
the `D1MigrationDiagnostic` type and SQLite's `languageService`. Use `@uncutsql/sqlite` for the
grammar and the AST types. All operations return [Effect](https://effect.website) values.
