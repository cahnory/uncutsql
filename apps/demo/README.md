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

The diff should report `{"changes":[]}`. The config selects the schema directory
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

Inspect `.local/evolution/migrations/*.sql` and `uncutsql.lock.json` beside them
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
```

The Effect SQL models and Kysely interfaces share the default branded IDs. A second Kysely module uses plain keys. Generation only reads the desired schemas. The separate
exercises run Kysely queries and an Effect SQL repository against in-memory SQLite databases. See the [queries](examples/codegen/queries.ts) and the [project quick start](../../docs/codegen.md).

## Tests

The demo's tests cover CLI/SQLite integration. Dialect-independent CLI tests live
in `libs/cli`; native execution tests live in `libs/sqlite-driver`.

## Roadmap

- [x] Verify a view trigger fires after a rebuild and report a changed live body.
- [x] Exercise a dependent view across a table rebuild and a column rename.

See the [workspace roadmap](../../docs/roadmaps/workspace.md) for cross-project sequencing.
