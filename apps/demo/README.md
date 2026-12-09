# Demo

This is a consumer of uncutsql. Each example under `examples/` is a small
project with its own `uncutsql.config.json`, which selects a dialect, and for
SQLite also a driver, by package name:

| Example                                                                                                                       | Shows                                                        |
| ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| [`single-file`](examples/single-file)                                                                                         | A whole schema in one `schema.uncut.sql` file                |
| [`multipart`](examples/multipart)                                                                                             | The same schema split across a directory of `*.uncut.sql`    |
| [`evolution`](examples/evolution)                                                                                             | Successive schema revisions: diff, migrations and a rename   |
| [`codegen`](examples/codegen)                                                                                                 | Kysely interfaces and Effect SQL models from a SQLite schema |
| [`codegen-postgresql`](examples/codegen-postgresql), [`-mysql`](examples/codegen-mysql), [`-duckdb`](examples/codegen-duckdb) | The same generators on other dialects                        |
| [`postgresql-adoption`](examples/postgresql-adoption)                                                                         | An existing PostgreSQL database brought under migrations     |

Run these commands from the **repository root** after `pnpm install`. No build
is needed; workspace packages export TypeScript source.

```sh
# Effect composition, AST output and JSON logging
pnpm demo

# CLI help
pnpm demo:cli --help
```

`pnpm demo:cli` runs inside `apps/demo`, so input and output paths are relative
to that directory. Paths inside a config are relative to the config file. Pass
`--config` to choose an example. `pnpm cli` is the generic CLI, running from
your current directory.

Generated migrations and SQLite databases go to the ignored `apps/demo/.local/`
directory, one subdirectory per example.

## Single-file schema

The config points `schema` at one file, so every command reads it without a path.

```sh
# Validate the syntax and print canonical SQL
pnpm demo:cli --config examples/single-file/uncutsql.config.json check
pnpm demo:cli --config examples/single-file/uncutsql.config.json format

# Generate the initial migration and apply it
pnpm demo:cli --config examples/single-file/uncutsql.config.json generate
pnpm demo:cli --config examples/single-file/uncutsql.config.json apply .local/single-file/app.sqlite
```

Edit `examples/single-file/schema.uncut.sql`, for example by adding a column,
and run the last two commands again to generate and apply the next migration.
With no change, they print `No schema changes.` and `Database is up to date.`

## Multipart schema

The multipart example splits the same baseline into `users.uncut.sql` and
`blog/posts.uncut.sql`. The posts table references users across files. Compare
the directory with the single-file version, then generate and apply its migration.

```sh
pnpm demo:cli --config examples/multipart/uncutsql.config.json diff examples/single-file/schema.uncut.sql examples/multipart/schema
pnpm demo:cli --config examples/multipart/uncutsql.config.json generate
pnpm demo:cli --config examples/multipart/uncutsql.config.json apply .local/multipart/app.sqlite
```

The diff should report an empty list, `"changes": []`. The config selects the schema directory
and keeps this example's migration history under `.local/multipart/migrations`.
Run the last two commands again to see the up-to-date messages.

## Evolve a schema

`examples/evolution` holds four revisions of one schema. Its config names no
schema, so each command takes a revision as an argument.

| File                 | Revision                                                                |
| -------------------- | ----------------------------------------------------------------------- |
| `schema.sql`         | The baseline: users and posts                                           |
| `schema-expand.sql`  | Adds a nullable `email` column, the `active_users` view and its trigger |
| `schema-next.sql`    | Adds uniqueness and CHECK constraints, which rebuild both tables        |
| `schema-renamed.sql` | Renames `users.name` to `display_name`                                  |

Compare two revisions and preview a migration without writing or executing it:

```sh
pnpm demo:cli --config examples/evolution/uncutsql.config.json diff examples/evolution/schema.sql examples/evolution/schema-next.sql
pnpm demo:cli --config examples/evolution/uncutsql.config.json migration examples/evolution/schema.sql examples/evolution/schema-next.sql
```

### Generate and apply migrations

Run the following in order. The first generation creates `.local/evolution/migrations`.

```sh
# Create the initial migration and its schema lock, then apply it
pnpm demo:cli --config examples/evolution/uncutsql.config.json generate examples/evolution/schema.sql
pnpm demo:cli --config examples/evolution/uncutsql.config.json apply .local/evolution/app.sqlite

# Add a nullable email column and the active_users view
pnpm demo:cli --config examples/evolution/uncutsql.config.json generate examples/evolution/schema-expand.sql
pnpm demo:cli --config examples/evolution/uncutsql.config.json apply .local/evolution/app.sqlite

# Add uniqueness and a CHECK constraint, exercising the table-rebuild planner
pnpm demo:cli --config examples/evolution/uncutsql.config.json generate examples/evolution/schema-next.sql
pnpm demo:cli --config examples/evolution/uncutsql.config.json apply .local/evolution/app.sqlite

# Query the view after rebuilding its source table
sqlite3 apps/demo/.local/evolution/app.sqlite 'SELECT id, user_name FROM active_users;'

# Repeating the final operations makes no changes
pnpm demo:cli --config examples/evolution/uncutsql.config.json generate examples/evolution/schema-next.sql
pnpm demo:cli --config examples/evolution/uncutsql.config.json apply .local/evolution/app.sqlite
```

Inspect `.local/evolution/migrations/*.up.sql`, `*.down.sql` and `uncutsql.lock.json` beside them
to see generated SQL and the recorded baseline. The database tracks applied
history separately. To start over, delete `apps/demo/.local/evolution`.

The expand, next and renamed revisions declare an INSTEAD OF DELETE trigger on
`active_users`. Deleting a row through the view sets the user’s status to
`disabled` and preserves the row in `users`.

### Resolve a column rename

After the sequence above, rename `users.name` to `display_name`:

```sh
pnpm demo:cli --config examples/evolution/uncutsql.config.json generate examples/evolution/schema-renamed.sql --write-decisions .local/evolution/rename.json
```

In `.local/evolution/rename.json`, set the question's `resolution` to
`{"action":"rename","target":"display_name"}`. Choosing `{"action":"drop"}` instead
means removing the old data and treating the new column as unrelated; because
this example's new column is NOT NULL without a default, that choice cannot
populate existing rows successfully.

```sh
pnpm demo:cli --config examples/evolution/uncutsql.config.json generate examples/evolution/schema-renamed.sql --decisions .local/evolution/rename.json
# Inspect the new SQL and its explicit old-to-new column copy before applying.
pnpm demo:cli --config examples/evolution/uncutsql.config.json apply .local/evolution/app.sqlite
```

Decisions are saved inside the generated migration. Editing the schema or
advancing the baseline invalidates an old decision file.

## Generate Kysely interfaces and Effect SQL models

The SQLite codegen example declares accounts in a STRICT table and orders in a
dynamic table. It includes required inputs, a nullable reviewer FK, a generated
display name, a timestamp default and a view with an omission diagnostic.

```sh
pnpm demo:cli --config examples/codegen/uncutsql.config.json codegen
pnpm demo:cli --config examples/codegen/uncutsql.config.json codegen --check
node apps/demo/examples/codegen/exercise.ts
node apps/demo/examples/codegen/effect-sql.ts
node apps/demo/examples/codegen/zod-input.ts
```

The Effect SQL models and Kysely interfaces share the default branded IDs. A second Kysely module uses plain keys. Generation only reads the desired schemas. The separate
exercises run Kysely queries and an Effect SQL repository against in-memory SQLite databases. `zod-input.ts` parses untrusted JSON with the generated Zod insert schema before a Kysely insert. See the [queries](examples/codegen/queries.ts) and the [project quick start](../../docs/codegen.md).

`zod-input.ts` and `effect-sql.ts` also show insert schemas refusing a `note`
longer than its `VARCHAR(200)` and `NaN` as a `customer_id`.

## PostgreSQL insert limits

The Zod and Effect insert schemas of the PostgreSQL example refuse an `email`
longer than its `varchar(320)` and an order `total` with three fractional digits
(`numeric(12, 2)`, mapped to `string`). Neither command needs a database:

```sh
node apps/demo/examples/codegen-postgresql/zod-input.ts
node apps/demo/examples/codegen-postgresql/effect-sql.ts
```

## PostgreSQL `account_plan` enum

[`examples/codegen-postgresql/schema/accounts.uncut.sql`](examples/codegen-postgresql/schema/accounts.uncut.sql)
declares the plan of an account as an enum:

```sql
CREATE TYPE account_plan AS ENUM ('free', 'pro');

CREATE TABLE accounts (
  -- other columns
  plan account_plan NOT NULL DEFAULT 'free'
);
```

- Generated code types `plan` as `"free" | "pro"`, as for the `enum('free', 'pro')`
  column of the MySQL and DuckDB demos.
- Add a label in the list, at the position where it should sort. The migration
  uses `ALTER TYPE … ADD VALUE`.
- A new label cannot be used in the migration that adds it, for example as the
  default. Generate and apply the migration that adds it, then make the change
  that uses it.
- Labels cannot be removed or reordered in place. To remove one, answer
  `migrate`: the draft rebuilds the type and you write the statement that
  converts the values (see
  [Migrate](../../libs/cli/README.md#migrate-expand-fill-and-contract)). Or
  declare the wanted labels under a new type name and point the columns to it:
  the migration converts them through `text`, which rewrites the table and
  fails on rows holding a removed label.
- `apply` fails if the labels were changed in the database.

## PostgreSQL comments

The same file documents the table and the `plan` column:

```sql
COMMENT ON TABLE accounts IS 'Customer accounts.';

COMMENT ON COLUMN accounts.plan IS 'Billing plan: ''free'' until upgraded.';
```

- The generated Kysely interfaces and Effect SQL models carry both as `/** … */`
  documentation comments.
- Changing a comment gives a migration with one `COMMENT ON` statement. Removing
  the statement from the schema gives `COMMENT ON … IS NULL`.
- `apply` fails if a comment was changed in the database.

## PostgreSQL `updated_at` trigger

[`examples/codegen-postgresql/schema/tickets.uncut.sql`](examples/codegen-postgresql/schema/tickets.uncut.sql)
keeps `tickets.updated_at` current:

```sql
CREATE TABLE tickets (
  -- other columns
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN NEW.updated_at := now(); RETURN NEW; END$$;

CREATE TRIGGER tickets_set_updated_at BEFORE UPDATE ON tickets FOR EACH ROW EXECUTE FUNCTION set_updated_at();
```

- The default fills the column on insert, and makes it optional in the generated
  insert types. The generators do not read triggers or function bodies.
- `now()` is the start of the transaction. Use `clock_timestamp()` for the time
  of the update itself.
- A changed body is migrated with `CREATE OR REPLACE FUNCTION`, and the trigger
  stays in place, including across a column type change that rewrites the table.
- `apply` fails if the function body was edited in the database, or if the
  trigger was disabled there.

Generate the migration from the repository root, then apply it to an empty
PostgreSQL database:

```sh
pnpm demo:cli --config examples/codegen-postgresql/uncutsql.config.json generate examples/codegen-postgresql/schema .local/postgresql
pnpm demo:cli --config examples/codegen-postgresql/uncutsql.config.json --driver @uncutsql/postgresql-driver apply postgresql://localhost/uncutsql_demo .local/postgresql
```

## Adopt an existing PostgreSQL database (Hoppscotch)

[`examples/postgresql-adoption`](examples/postgresql-adoption) brings a database
that UncutSQL did not create under migrations, then changes it:

- [`upstream/`](examples/postgresql-adoption/upstream/README.md) is an unchanged
  copy of the 22 Prisma migrations of Hoppscotch (MIT).
- [`auth.sql`](examples/postgresql-adoption/auth.sql) stands in for the
  `auth.users` table of Supabase Auth. `managedSchemas` is `["public"]`, so
  `auth` is never altered. Hoppscotch itself does not use Supabase.
- The change links each user to an auth account: it declares `auth.users` as
  external in `schema/3-externals.uncut.sql`, and adds `"authUserId"` and its
  foreign key to `schema/6-tables/public/user.uncut.sql`. A new column must come
  after the existing ones.
- `schema/` (after the change), `migrations/` and `generated/` are what the
  commands write. The `json` mapping to `string` assumes a driver that returns
  JSON as text.

Run the whole sequence from the repository root, on embedded PostgreSQL 18.7 or on
the PostgreSQL 18.7 server named by `UNCUTSQL_POSTGRES_URL`:

```sh
pnpm --filter @uncutsql/demo exec node --test tests/postgresql-adoption.test.ts
```

In your own project, the same sequence is:

```sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f auth.sql    # stand-in for Supabase Auth
for f in upstream/migrations/*/migration.sql; do psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "$f"; done
uncutsql extract "$DATABASE_URL" schema
uncutsql generate
uncutsql adopt "$DATABASE_URL" 1
# declare auth.users and add "authUserId", as described above
uncutsql generate --confirm-externals
uncutsql apply "$DATABASE_URL"
uncutsql codegen
uncutsql compact 2 --yes --replay-database "$SCRATCH_URL"   # optional
```

`extract` refuses to overwrite a schema, so start without `schema/`, `migrations/`
and `generated/`. To check the committed generated code without a database:

```sh
pnpm demo:cli --config examples/postgresql-adoption/uncutsql.config.json codegen --check
```

When a change to UncutSQL alters an output, the test fails on the file comparison.
To refresh the files, run the sequence up to `codegen` in a scratch copy of the
example, then copy back `schema/`, `migrations/` and `generated/`.

## Tests

The demo's tests run the CLI end to end on SQLite, PostgreSQL, D1, libSQL, MySQL,
MariaDB and DuckDB, and check the examples' generated code. Dialect-independent
CLI tests live in `libs/cli`; native execution tests live in each driver package.

## Roadmap

- [x] Verify a view trigger fires after a rebuild and report a changed live body.
- [x] Exercise a dependent view across a table rebuild and a column rename.

See the [workspace roadmap](../../docs/roadmaps/workspace.md) for cross-project sequencing.
