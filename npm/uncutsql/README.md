# UncutSQL

**Your database schema, written as plain SQL, is the source of truth.** UncutSQL checks and
formats your `CREATE` statements, generates reviewed migrations from your edits, applies them
safely, and generates TypeScript types from the same schema.

> UncutSQL is at an early stage (0.1). Expect changes between releases.

This `uncutsql` package only holds a starter configuration. The tool itself is split into
packages that you install side by side:

| Package                   | Purpose                                          |
| ------------------------- | ------------------------------------------------ |
| `@uncutsql/cli`           | The `uncutsql` command.                          |
| `@uncutsql/sqlite`        | Read SQLite schemas and write SQLite migrations. |
| `@uncutsql/sqlite-driver` | Apply migrations to a SQLite database file.      |

## Get started

Node.js 24.11 or later is required.

```sh
npm install --save-dev @uncutsql/cli @uncutsql/sqlite @uncutsql/sqlite-driver
npx uncutsql init
```

`init` creates `uncutsql.config.json`, an empty `schema.uncut.sql` and a `migrations/`
directory. Write your tables in `schema.uncut.sql`, then:

```sh
npx uncutsql generate          # write the next migration
npx uncutsql apply app.sqlite  # apply it
```

## Use the preset instead of `init`

The preset is the configuration `init` would write for SQLite with default paths:

```json
{
  "dialect": "@uncutsql/sqlite",
  "driver": "@uncutsql/sqlite-driver",
  "schema": "schema.uncut.sql",
  "migrations": "migrations"
}
```

Copy it into a new project (the command refuses to overwrite an existing file):

```sh
npm install --save-dev uncutsql
node -e "const fs = require('node:fs'); fs.copyFileSync(require.resolve('uncutsql/sqlite-config.json'), 'uncutsql.config.json', fs.constants.COPYFILE_EXCL)"
```

To split the schema across several files, set `schema` to a directory of `*.uncut.sql` files.

## Learn more

Documentation, PostgreSQL and MySQL support, code generation and the VS Code extension:
[github.com/cahnory/uncutsql](https://github.com/cahnory/uncutsql).
