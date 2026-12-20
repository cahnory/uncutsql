# UncutSQL for VS Code

Language support for [UncutSQL](https://github.com/cahnory/uncutsql) schema files.

- **Problems**: syntax errors in your schema appear as you type, at the exact position. Across
  the project, a `REFERENCES` target that no file declares is a **warning** (SQLite accepts it,
  and your migrations remain the authority), and a table or column declared more than once is an
  **error** that links to the other declarations. While any project file has a syntax error,
  these two checks are suspended and each open file says which file has errors.
- **Outline**: tables and their columns, indexes, views (and, for PostgreSQL, schemas) in the
  Outline view and breadcrumbs.
- **Go to Definition** (F12): from a table or column in a `REFERENCES` clause to its
  declaration, even in another schema file.
- **Hover**: over a `REFERENCES` target, the declaration it resolves to, with its file, line and
  source line. Over a table or column declaration, how many foreign key references in the project
  point to it. An unresolved reference shows no hover. When the configuration has `mappers`,
  hovers on tables, columns and `REFERENCES` targets also show, per mapper profile, the types the
  mapper gives them (a table shows its row type), marked `(stale)` while the schema has errors.
  Profiles that describe the same types are shown once. The `uncutsql.hover.mappers` setting (user
  or workspace) lists the profile names to show and their order; unset shows all.
- **Mapper problems**: when the configuration has `mappers`, the diagnostics of each profile (for
  example a type override on a column that cannot be written) appear in the Problems panel while
  you edit the schema, prefixed with the profile name, such as `[application] …`. They sit on the
  table or column they concern, or at the start of the configuration file when they concern
  neither. While the schema has errors, the last mapper problems stay.
- **Find references** (Shift+F12): on a table or column declaration, or on a reference to it, lists
  every foreign key reference to it in the project, and the declaration when the request includes
  it. Only foreign key clauses are indexed: uses in indexes, constraints, views and triggers are not
  listed yet.
- **Rename** (F2): on a table or column declaration or reference, renames it in every project file,
  open or not, quoting the new name when the dialect requires it (`order` becomes `"order"`). A
  qualifier such as `public.` is never edited. Rename is all or nothing and is refused, with a
  message naming the file, when a project file has a syntax error or a statement that cannot apply;
  when a view, trigger, `CHECK`
  constraint, `DEFAULT` or generated column expression, or index expression contains the same name
  (even if it denotes another table or column); for SQLite `TEMP` tables; and for an invalid name
  (in PostgreSQL, longer than 63 bytes). Dialects without a language service rename support, such
  as a custom one, do not offer rename.
- **Completion**: suggests table and column names from the whole project, open files or not,
  quoted or schema-qualified when the dialect requires it. Each suggestion shows the file that
  declares it. See [Completion](#completion).
- **Comments in JSON files**: `.uncutsqlrc.json`, `uncutsql.config.json`, `uncutsql.decisions.json`,
  `draft.decisions.json` and `uncutsql.rebase.json` open as JSON with Comments, so comments and
  trailing commas, which the CLI accepts, are not reported as errors.

## Statements in order

The statements of a file are read in order, as the dialect understands them:

- A statement that cannot apply, such as adding a column that already exists, is an error in
  Problems at that statement. Statements on objects that the file never declares are only checked
  by the CLI, except in a migration down, which is checked against the schema after its up (see
  [Which files are checked](#which-files-are-checked)).
- Completion, Go to Definition and hover follow `ALTER TABLE` and `DROP`: an added column is
  suggested after it is added, a dropped one is not, and after `ALTER TABLE a RENAME TO b` a use
  of `b` leads to that statement.
- Rename edits one name of an object: renaming `a` leaves the uses of `b`.

The dialect packages list their limits:
[SQLite](https://github.com/cahnory/uncutsql/blob/main/libs/sqlite/README.md#editor-support),
[PostgreSQL](https://github.com/cahnory/uncutsql/blob/main/libs/postgresql/README.md#editor-support).

## Completion

Names are suggested at these places, including each following item of a list:

| Where                                                                | Suggests |
| -------------------------------------------------------------------- | -------- |
| `REFERENCES ▮`                                                       | tables   |
| `REFERENCES t (▮`                                                    | columns  |
| `PRIMARY KEY (▮`, `UNIQUE (▮` and `FOREIGN KEY (▮` table constraints | columns  |
| `CREATE INDEX … ON ▮`                                                | tables   |
| `CREATE INDEX … ON t (▮` (plain column names)                        | columns  |
| PostgreSQL: `ALTER TABLE ▮`                                          | tables   |
| PostgreSQL: `ALTER TABLE t ADD …` key constraints, as above          | columns  |
| PostgreSQL: `ALTER TABLE t ALTER COLUMN ▮`                           | columns  |

In PostgreSQL, tables outside `public`, external ones included, are inserted qualified
(`app.orders`), and after a written schema (`app.▮`) only that schema's tables are suggested.

While a file has a syntax error or a statement that cannot apply, as it usually does while you
type, its suggestions come from the last version of it without errors since it was opened.

Limits:

- No names inside expressions (`CHECK`, `DEFAULT`, `WHERE`, index expressions), views or triggers.
- No keywords, types or functions.
- A closed file that has a syntax error or a statement that cannot apply suggests nothing.
- PostgreSQL: no suggestions for `ALTER SEQUENCE … OWNED BY ▮`.
- Dialects without completion support in their language service, such as a custom one, get none.
  The editor's own word suggestions may still appear.

The extension works in trusted local workspaces and requires VS Code 1.110 or later.

Install **UncutSQL** from the Extensions view, or with
`code --install-extension uncutsql.uncutsql-vscode`. VS Code forks such as VSCodium and Cursor
install it from [Open VSX](https://open-vsx.org/extension/uncutsql/uncutsql-vscode).

## Which files are checked

The extension looks for the nearest UncutSQL configuration (`uncutsql.config.json` or any
other [configuration file](https://github.com/cahnory/uncutsql/blob/main/libs/cli/README.md#configuration)) from the SQL file up to the
workspace folder.

- If the configuration's `schema` is a **file**, that file is checked.
- If it is a **directory**, every `*.uncut.sql` file inside it is checked, and references
  resolve across them.
- Without a configured schema, each `*.uncut.sql` file is checked on its own.

A migration down (`NNNNNN.down.sql` or `draft.down.sql`) of a configured project is checked, with
completion, against the schema after its up, read from the saved files. It shows errors and offers
completion only. It is skipped, and the **UncutSQL** status item says why, for a baseline or
unavailable down and when the migrations through its up cannot be read or replayed (for example,
once you save an edit to the down of the latest migration, it no longer matches the lock). Other
`*.down.sql` files are left alone, even when configured as the schema file.

## Dialects

The extension uses the `dialect` from your configuration, loaded from your project's
`node_modules`, so it always matches the version the CLI uses.

| Dialect                | Support                                                                    |
| ---------------------- | -------------------------------------------------------------------------- |
| `@uncutsql/sqlite`     | Built in. Used when there is no configuration or no `dialect` in it.       |
| `@uncutsql/postgresql` | Unquoted names fold to lower case; unqualified tables resolve in `public`. |
| `@uncutsql/d1`         | Same as SQLite.                                                            |
| `@uncutsql/mysql`      | Not available yet.                                                         |
| `@uncutsql/mariadb`    | Not available yet.                                                         |
| `@uncutsql/duckdb`     | Not available yet.                                                         |
| `@uncutsql/libsql`     | Not available yet.                                                         |

If the configured dialect cannot be loaded or has no editor support, the extension shows a
warning once and leaves that project's files alone. It never falls back to SQLite for a project
that selects another dialect.

## Status items

Next to the `SQL` language mode, schema documents show these status items: your `*.uncut.sql` files, a configuration's single `schema` file, and the migration downs of a configured project. Other SQL files show none.

- **UncutSQL** shows the configuration's path, or `No configuration: SQLite defaults`. Select it to open the configuration. It shows an error when the configuration cannot be read.
- **Dialect** shows the dialect's name and installed version, such as `postgresql 0.9.0`, or its relative path for a local dialect file. It adds `experimental` when the dialect is experimental, and select it to open the package's `package.json`. When the dialect fails to load, it shows an error with the configured name and the reason.
- **Mappers** shows the number of mapper profiles, such as `2 mappers`. Its detail lists one line per profile with the package and version, such as `application: @uncutsql/typescript 0.7.0`, or the relative path of a local mapper file. Select it to open the configuration at its `mappers` key.
- **Version** shows `bundled 0.8.0` or `workspace 0.8.0`: the `@uncutsql/cli` the extension uses. It shows a warning when the bundled copy is in use and the workspace installs another version. Select it to run **UncutSQL: Select Version**.

## Workspace version

By default the extension uses the UncutSQL it bundles. **UncutSQL: Select Version** offers the bundled version and the `@uncutsql/cli` your project installs, with their version numbers. Choosing the workspace version writes the `uncutsql.sdk` setting (the path of the `@uncutsql/cli` package directory, relative to the workspace folder) to the folder's settings; choosing the bundled version removes it. When the project installs another version, the extension offers the switch once per workspace.

The workspace version runs code from your project, so `uncutsql.sdk` is used only after you choose it with the command or the prompt: a value copied from elsewhere is ignored until then.

The extension supports `@uncutsql/cli` from the bundled version up to the end of its caret range (same major, and for `0.x` the same minor), and requires the configuration-validation capability: `configValidationCapability === 1` with a `resolveStructuralConfig` function. A version outside the range, or one without the capability, is refused with a warning naming both versions, and the bundled copy is used.

## Troubleshooting

- **Nothing happens.** Check that the workspace is trusted and that the dialect package is
  installed in the project.
- **Changes to a local dialect module are ignored.** If your configuration points to a module
  file such as `./dialect.mjs`, run **Developer: Restart Extension Host** after editing it.
  Changes to configuration files are picked up automatically.

To build and run the extension from the repository, see [DEVELOPMENT.md](https://github.com/cahnory/uncutsql/blob/main/apps/vscode/DEVELOPMENT.md).
