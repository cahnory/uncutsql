# Demo

This is a consumer of uncutsql. Its `uncutsql.config.json` selects
`@uncutsql/sqlite` and `@uncutsql/sqlite-driver` by package name. The CLI discovers
that file from the demo's working directory, just as in a user's project.

Run these commands from the **repository root** after `pnpm install`. No build
is needed; workspace packages export TypeScript source.

```sh
# Effect composition, AST output and JSON logging
pnpm demo

# CLI help, syntax validation and canonical SQL
pnpm demo:cli --help
pnpm demo:cli check examples/schema.sql
pnpm demo:cli format examples/schema.sql

# Compare schemas and preview a migration without writing or executing it
pnpm demo:cli diff examples/schema.sql examples/schema-next.sql
pnpm demo:cli migration examples/schema.sql examples/schema-next.sql
```

`pnpm demo:cli` runs inside `apps/demo`. Input paths and output paths are relative
to that directory. `pnpm cli` remains the generic CLI running from your current
working directory; it does not implicitly choose the demo's config.

## Generate Kysely interfaces and Effect SQL models

The schema-only example declares accounts in a STRICT table and orders in a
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

## Try a multipart schema

The multipart example splits the same baseline into `users.uncut.sql` and
`blog/posts.uncut.sql`. The posts table references users across files. From the
repository root, compare the directory with the single-file version, then use the
example's config to generate and apply its migration.

```sh
pnpm demo:cli diff examples/schema.sql examples/multipart/schema
pnpm demo:cli --config examples/multipart/uncutsql.config.json generate
pnpm demo:cli --config examples/multipart/uncutsql.config.json apply .local/multipart/app.sqlite
```

The diff should report `{"changes":[]}`. The config selects the schema directory
and keeps this example's migration history under `.local/multipart/migrations`.
Run the last two commands again to see the up-to-date messages.

## Generate and apply migrations

Run the following in order. Generated files and the SQLite database live in the
ignored `apps/demo/.local/` directory. The first generation creates the directory.

```sh
# Create the initial migration and its schema lock, then apply it
pnpm demo:cli generate examples/schema.sql .local/migrations
pnpm demo:cli apply .local/app.sqlite .local/migrations

# Add a nullable email column and the active_users view
pnpm demo:cli generate examples/schema-expand.sql .local/migrations
pnpm demo:cli apply .local/app.sqlite .local/migrations

# Add uniqueness and a CHECK constraint, exercising the table-rebuild planner
pnpm demo:cli generate examples/schema-next.sql .local/migrations
pnpm demo:cli apply .local/app.sqlite .local/migrations

# Query the view after rebuilding its source table
sqlite3 apps/demo/.local/app.sqlite 'SELECT id, user_name FROM active_users;'

# Repeating the final operations makes no changes
pnpm demo:cli generate examples/schema-next.sql .local/migrations
pnpm demo:cli apply .local/app.sqlite .local/migrations
```

Inspect `.local/migrations/*.sql` and `.local/migrations/uncutsql.lock.json` to
see generated SQL and the recorded baseline. The database tracks applied history
separately. To repeat from an empty database, choose a fresh directory and database
path (for example `.local/second/migrations` and `.local/second/app.sqlite`) for
all commands in the sequence.

To work directly from the demo directory instead:

```sh
cd apps/demo
pnpm cli check examples/schema.sql
pnpm cli format examples/schema-next.sql
```

The demo's tests cover CLI/SQLite integration. Dialect-independent CLI tests live
in `libs/cli`; native execution tests live in `libs/sqlite-driver`.

## Resolve a column rename

After the generation sequence above, try renaming `users.name` to `display_name`:

```sh
pnpm demo:cli generate examples/schema-renamed.sql .local/migrations --write-decisions .local/rename.json
```

In `.local/rename.json`, set the question's `resolution` to
`{"action":"rename","target":"display_name"}`. Choosing `{"action":"drop"}` instead
means removing the old data and treating the new column as unrelated; because
this example's new column is NOT NULL without a default, that choice cannot
populate existing rows successfully.

```sh
pnpm demo:cli generate examples/schema-renamed.sql .local/migrations --decisions .local/rename.json
# Inspect the new SQL and its explicit old-to-new column copy before applying.
pnpm demo:cli apply .local/app.sqlite .local/migrations
```

Decisions are saved inside the generated migration. Editing the schema or
advancing the baseline invalidates an old decision file.

The expand, next and renamed schemas declare an INSTEAD OF DELETE trigger on
`active_users`. Deleting a row through the view sets the user’s status to
`disabled` and preserves the row in `users`.

## Roadmap

- [x] Verify a view trigger fires after a rebuild and report a changed live body.
- [x] Exercise a dependent view across a table rebuild and a column rename.

See the [workspace roadmap](../../docs/roadmaps/workspace.md) for cross-project sequencing.
