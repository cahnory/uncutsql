<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg">
    <img src="docs/assets/logo.svg" alt="UncutSQL logo" width="112">
  </picture>
</p>

<h1 align="center">UncutSQL</h1>

<p align="center">
  <strong>Write your schema in plain SQL. Get safe, reviewable migrations and TypeScript types.</strong>
  <br>
  No DSL, no ORM, no data lost behind your back. For SQLite and PostgreSQL.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@uncutsql/cli"><img src="https://img.shields.io/npm/v/@uncutsql/cli?label=npm" alt="npm version"></a>
  <a href="https://github.com/cahnory/uncutsql/actions/workflows/ci.yml"><img src="https://github.com/cahnory/uncutsql/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/cahnory/uncutsql" alt="License"></a>
</p>

You keep `CREATE TABLE` files that describe the database you want. UncutSQL works out how to
get there: it writes each migration as a plain SQL file with its rollback, applies it, and
stops whenever a change could destroy data you have not agreed to lose.

## Why UncutSQL

- **It is just SQL.** Your schema is the `CREATE TABLE`, `CREATE INDEX` and `CREATE VIEW`
  statements you would write anyway, and every migration is a SQL file you read in code review.
  No schema language to learn, no hidden state.
- **Migrations write themselves.** Edit the schema, run `uncutsql generate`: you get the up
  script and its down script, including the table rebuilds SQLite needs when it cannot alter a
  table in place.
- **Your data is protected.** A removed table or column is never silently dropped or mistaken
  for a rename: you decide, once, and the decision is recorded. A type change or a data step is
  checked against the target column, so a value that cannot fit, or that the engine would
  silently alter, stops the migration instead of being truncated or coerced. A rollback that
  would lose data refuses to run.
- **History you can trust.** Migrations are chained by SHA-256 digests: `uncutsql verify`
  catches an edited, missing or reordered file, and `apply` refuses a database whose live
  schema drifted from the recorded one.
- **Offline and CI-friendly.** `generate` compares your schema with a lock file, never with a
  live database. Nothing to connect to until you apply.
- **Typed code from the same schema.** Generate [Kysely](https://kysely.dev) database types,
  [Effect SQL](https://effect.website) models and [Zod](https://zod.dev) schemas, with branded
  primary and foreign keys. Effect and Zod writes check the column limits (integer range, text
  length, decimal digits) before the value reaches the database.
- **Editor support.** The [VS Code extension](apps/vscode/README.md) reports errors as you
  type, completes table and column names, renames across files and jumps from a `REFERENCES`
  clause to its target.

## See it

Add a column and an index to your schema:

```sql
-- schema.uncut.sql
CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  display_name TEXT
) STRICT;

CREATE INDEX users_display_name ON users (display_name);
```

Ask UncutSQL for the migration. It also tells you what the migration will cost:

```console
$ npx uncutsql generate
Generated migrations/000002.up.sql
Updated migrations/uncutsql.lock.json
Cost preview of 000002.up.sql:
  statement 2: write lock: writes of the database wait until commit
  statement 3: builds index users_display_name on main.users
```

```sql
-- migrations/000002.up.sql
-- uncutsql-chain v1 e5651aa4… 9ab79241…
BEGIN;
ALTER TABLE "main"."users" ADD COLUMN "display_name" TEXT;
CREATE INDEX "main"."users_display_name" ON "users" ("display_name");
COMMIT;
```

The matching `000002.down.sql` removes the column again, and refuses to run once
`display_name` holds data. Now remove the column from the schema, and generation stops instead
of guessing:

```console
$ npx uncutsql generate
Unresolved migration decisions. Prepare a decision file and resolve each removal before planning.
Use --write-decisions [new-file] to start a review or --merge-decisions [file] to refresh an existing review. No migration was generated.
```

Apply when the SQL looks right:

```sh
npx uncutsql apply app.sqlite
```

> [!WARNING]
> UncutSQL is young (0.x). Commands, configuration and file formats can still change between
> releases. Review every generated migration before applying it.

## Supported databases

UncutSQL is built for **SQLite** and **PostgreSQL 18**. They are where the development effort
goes: the goal is full coverage of their schema SQL. SQLite's [syntax report](docs/syntax-coverage/sqlite.md)
reads 100% of its catalog and replay models 92.3% of it (all but attached databases and virtual tables); the reports measure both what parses and what replay models. A few SQLite forms outside the catalog are not parsed yet. PostgreSQL's
[syntax report](docs/syntax-coverage/postgresql.md) reads 90.9% of its catalog and replay models
90.5% of it; its role, database, tablespace, privilege, default privilege, owner, table, index, inheritance, partition, type, domain, collation, view, materialized view, sequence, schema, routine, aggregate, trigger, event trigger, rule, policy, extension, comment and extended statistics forms, operators, operator classes and families, casts, conversions, languages, transforms, access methods, text search objects, foreign data wrappers, servers, user mappings, foreign tables, publications, subscriptions and security labels, and its expressions parse and are modelled in full. A form not parsed yet is rejected with a file,
line and column; a parsed form the model does not support yet is refused with its file and
statement number. Neither is ever ignored. Roles, databases and tablespaces are checked in
migrations, but `generate` does not manage them.

|                                            | SQLite         | PostgreSQL 18 |
| ------------------------------------------ | -------------- | ------------- |
| Tables, indexes, views                     | ✓              | ✓             |
| Materialized views, sequences, routines    |                | ✓             |
| Triggers                                   | ✓              | ✓             |
| Rules, policies, extended statistics       |                | ✓             |
| Schemas as namespaces                      | `main`, `temp` | ✓             |
| Check, format, diff                        | ✓              | ✓             |
| Generate, apply and roll back migrations   | ✓              | ✓             |
| Data migrations (drafts, `finalize`)       | ✓              | ✓             |
| Extract the schema of an existing database | ✓              | ✓             |
| Adopt an existing database, compact        | ✓              | ✓             |
| Kysely, Effect SQL and Zod code generation | ✓              | ✓             |
| VS Code language support                   | ✓              | ✓             |

Each README lists exactly what it accepts today: [SQLite](libs/sqlite/README.md),
[PostgreSQL](libs/postgresql/README.md). How much of each engine's grammar the dialect parses is
measured form by form against the engine itself: [SQLite](docs/syntax-coverage/sqlite.md),
[PostgreSQL](docs/syntax-coverage/postgresql.md).

### Experimental dialects

> [!CAUTION]
> MySQL, MariaDB, DuckDB, Cloudflare D1 and libSQL are **experimental**. They are proofs of
> concept, not actively developed: they exist to check that the architecture holds for needs
> that SQLite and PostgreSQL alone would not reveal. Their packages are published, but their
> coverage is partial, they can lag behind or break between releases, and gaps are not
> prioritized. Do not rely on them for production databases.

|                                          | MySQL 8.4 LTS | MariaDB 12.3 LTS | DuckDB 2.0 | Cloudflare D1 | libSQL 0.9 |
| ---------------------------------------- | ------------- | ---------------- | ---------- | ------------- | ---------- |
| Schema SQL                               | partial       | MySQL's          | partial    | SQLite's      | SQLite's ¹ |
| Generate, apply and roll back migrations | ✓             | ✓                | ✓          | ✓             | ✓          |
| Data migrations (drafts, `finalize`)     | not yet       | not yet          | not yet    | not yet       | not yet    |
| Extract, adopt an existing database      | not yet       | not yet          | not yet    | ✓             | ✓          |
| Compact                                  | not yet       | not yet          | not yet    | not yet       | ✓          |
| Kysely, Effect SQL and Zod generation    | ✓             | not yet          | ✓          | ✓             | ✓          |
| VS Code language support                 | not yet       | not yet          | not yet    | ✓             | not yet    |

¹ With `RANDOM ROWID` and vector columns.

Their READMEs describe what each one accepts: [MySQL](libs/mysql/README.md),
[MariaDB](libs/mariadb/README.md), [DuckDB](libs/duckdb/README.md),
[Cloudflare D1](libs/d1/README.md), [libSQL](libs/libsql/README.md).

### Experimental plugins

A dialect or a driver can declare itself experimental. The five dialects above and their drivers
do, and so can a third-party plugin. The CLI then refuses to load it until your configuration
accepts it by name, once for the dialect and once for the driver:

```json
{
  "dialect": "@uncutsql/mysql",
  "driver": "@uncutsql/mysql-driver",
  "experimentalDialect": "mysql",
  "experimentalDriver": "mysql"
}
```

`uncutsql init` asks you to confirm and writes these keys for you. On the command line,
`--experimental-dialect <name>` and `--experimental-driver <name>` do the same for one command.
The error message gives the exact name to use. When a plugin is no longer experimental, its key
is ignored, and you can remove it.

## Quick start

UncutSQL requires **Node.js 22.19** or later, and **24.11** or later for the drivers built on
Node's built-in SQLite (SQLite, Cloudflare D1 and libSQL). The CLI, the dialect (which
understands SQL) and the driver (which talks to the database) are separate packages. Install
the three for SQLite:

```sh
npm install --save-dev @uncutsql/cli @uncutsql/sqlite @uncutsql/sqlite-driver
npx uncutsql init
```

`init` asks for a dialect, a driver and the paths to use, then creates
`uncutsql.config.json`, an empty `schema.uncut.sql` and a `migrations/` directory.

Write your first table in `schema.uncut.sql`, then:

```sh
npx uncutsql check              # validate the syntax
npx uncutsql diff               # see what changed since the last migration
npx uncutsql generate           # write the 000001.up.sql/000001.down.sql pair and the schema lock
npx uncutsql apply app.sqlite   # apply pending migrations to the database
```

From then on, the loop is always the same: **edit the schema, `generate`, review the SQL,
`apply`.** Commit the schema files, the numbered migrations and `migrations/uncutsql.lock.json`
together.

The [CLI guide](libs/cli/README.md) covers every command, the configuration file, schema
directories, renames and removals, rollbacks and CI usage.

## How it works

```mermaid
flowchart LR
  Schema["schema.uncut.sql<br/>(desired state)"] -->|uncutsql generate| Migrations["migrations/000001.up.sql, 000001.down.sql …<br/>+ uncutsql.lock.json"]
  Migrations -->|uncutsql apply| Database[("Database<br/>+ __uncutsql_migrations")]
  Schema -->|uncutsql codegen| Code["Kysely types<br/>Effect SQL models<br/>Zod schemas"]
```

- The **schema files** describe the state you want. They can be a single file or a directory
  of `*.uncut.sql` files.
- The **lock file** records the schema as of the latest generated migration. `generate`
  compares your schema with it, never with a live database, so generation works offline.
- Each **migration** is a pair of plain SQL files you can read and review: the up file and the
  down file that undoes it. The up file records its parent's digest and its resulting schema's
  digest in a leading comment.
- The **database** records which migrations it has applied in a reserved
  `__uncutsql_migrations` table. `apply` checks that the live schema still matches before
  running anything.

## Renames and removals

When a table or column disappears from the schema, UncutSQL cannot know whether you dropped
it or renamed it. Generation stops and asks:

```sh
npx uncutsql generate --interactive
```

Or record the answers in a reviewable file:

```sh
npx uncutsql generate --write-decisions   # creates uncutsql.decisions.json
# set each "resolution" to drop, drop_if_empty or rename
npx uncutsql generate
```

See [Review removals and renames](libs/cli/README.md#review-removals-and-renames).

## Data migrations

Data steps (a seed, a backfill, a cleanup) go in a draft migration. `generate --draft` writes the
draft pair, you edit it, and `finalize` checks it and publishes it:

```sh
npx uncutsql generate --draft   # writes draft.up.sql and draft.down.sql
# Edit the fill in draft.up.sql (and draft.down.sql).
npx uncutsql finalize           # checks them and publishes the next numbered migration
```

When a type change must move data, answer `migrate`: `generate` writes expand, fill and contract,
and the fill reads the old column as `__uncutsql_old_<column>`:

```sql
-- Fill: write the data step here.
-- main.people.__uncutsql_old_age still holds the old values.
UPDATE people SET age = CAST(replace(__uncutsql_old_age, ' years', '') AS INTEGER);
```

Data statements work on SQLite and PostgreSQL; the experimental dialects refuse them. See
[Drafts and data migrations](libs/cli/README.md#drafts-and-data-migrations) and
[Migrate: expand, fill and contract](libs/cli/README.md#migrate-expand-fill-and-contract).

## Generate TypeScript code

Add a mapper profile and one or more generators to the configuration, then run
`npx uncutsql codegen`. Generation reads only the schema files: it needs no database, driver
or migration directory.

```json
{
  "dialect": "@uncutsql/sqlite",
  "schema": "./schema.uncut.sql",
  "mappers": { "app": { "plugin": "@uncutsql/typescript" } },
  "generators": {
    "db": { "plugin": "@uncutsql/generator-kysely", "mapper": "app", "output": "./generated" }
  }
}
```

```ts
import type { Kysely } from "kysely";

import type { DB } from "./generated/database.js";

export const addUser = (db: Kysely<DB>, email: string) =>
  db.insertInto("users").values({ email }).returning("id").executeTakeFirstOrThrow();
```

The [code generation guide](docs/codegen.md) covers Kysely, Effect SQL, Zod, `@uncutsql/query`,
[write limits](docs/codegen.md#write-limits), PostgreSQL driver settings and CI checks.

The [continuous integration guide](docs/ci.md) covers `uncutsql ci`, the GitHub action, GitLab CI
and git hooks.

## Packages

| Package                                                         | Use it to                                                            |
| --------------------------------------------------------------- | -------------------------------------------------------------------- |
| [@uncutsql/cli](libs/cli/README.md)                             | Run the `uncutsql` command. Always needed.                           |
| [@uncutsql/sqlite](libs/sqlite/README.md)                       | Read and write SQLite schemas.                                       |
| [@uncutsql/sqlite-driver](libs/sqlite-driver/README.md)         | Apply migrations to a SQLite database file.                          |
| [@uncutsql/postgresql](libs/postgresql/README.md)               | Read and write PostgreSQL schemas.                                   |
| [@uncutsql/postgresql-driver](libs/postgresql-driver/README.md) | Apply migrations to a PostgreSQL 18 server.                          |
| [@uncutsql/typescript](libs/typescript/README.md)               | Map a schema to TypeScript types (the mapper for code generation).   |
| [@uncutsql/generator-kysely](libs/generator-kysely/README.md)   | Generate Kysely `DB` interfaces.                                     |
| [@uncutsql/generator-effect](libs/generator-effect/README.md)   | Generate Effect SQL model classes.                                   |
| [@uncutsql/generator-zod](libs/generator-zod/README.md)         | Generate Zod schemas for rows and writes.                            |
| [@uncutsql/query](libs/query/README.md)                         | Write typed queries and mutations over the graph of your schema.     |
| [@uncutsql/generator-query](libs/generator-query/README.md)     | Generate the graph schema module of `@uncutsql/query`.               |
| [@uncutsql/core](libs/core/README.md)                           | Build your own dialect, driver or generator.                         |
| [@uncutsql/codec](libs/codec/README.md)                         | Write bidirectional parsers (the library the dialects are built on). |
| [uncutsql](libs/uncutsql/README.md)                             | Reserve the name: its command runs `@uncutsql/cli` when installed.   |
| [UncutSQL for VS Code](apps/vscode/README.md)                   | Get diagnostics, Outline and go-to-definition in the editor.         |

Experimental packages, see [Experimental dialects](#experimental-dialects):

| Package                                                   | Use it to                                           |
| --------------------------------------------------------- | --------------------------------------------------- |
| [@uncutsql/mysql](libs/mysql/README.md)                   | Read and write MySQL schemas.                       |
| [@uncutsql/mysql-driver](libs/mysql-driver/README.md)     | Apply migrations to a MySQL 8.4 LTS server.         |
| [@uncutsql/mariadb](libs/mariadb/README.md)               | Read and write MariaDB schemas.                     |
| [@uncutsql/mariadb-driver](libs/mariadb-driver/README.md) | Apply migrations to a MariaDB 12.3 LTS server.      |
| [@uncutsql/duckdb](libs/duckdb/README.md)                 | Read and write DuckDB schemas.                      |
| [@uncutsql/duckdb-driver](libs/duckdb-driver/README.md)   | Apply migrations to a DuckDB database file.         |
| [@uncutsql/d1](libs/d1/README.md)                         | Write Cloudflare D1 migrations from SQLite schemas. |
| [@uncutsql/d1-driver](libs/d1-driver/README.md)           | Apply migrations to a local or remote D1 database.  |
| [@uncutsql/libsql](libs/libsql/README.md)                 | Read and write libSQL schemas.                      |
| [@uncutsql/libsql-driver](libs/libsql-driver/README.md)   | Apply migrations to a libSQL database file.         |

You only install the CLI, one dialect, its driver if you run migrations, and the code
generation packages if you use them.

## Try it from this repository

The [demo](apps/demo/README.md) walks through checks, migrations, a column rename, multipart
schemas and code generation on a SQLite database, using the packages in this repository.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for the workspace setup, checks and where the design
and maintenance notes live.
