# uncutsql-vscode

## 0.12.2

### Patch Changes

- 44e90a9: A schema directory is analysed in dependency order, as the CLI loads it: a file that declares a table, type or schema is read before the files that need it. Two files that need each other are reported as a cycle, and the status keeps the last result.

## 0.12.1

### Patch Changes

- 6b91c8e: The extension starts again: it bundled the UMD build of `jsonc-parser`, which loads `./impl/*` files the bundle does not have, and now bundles its ESM build.

## 0.12.0

### Minor Changes

- a1f0a3a: UncutSQL configuration and decision files open as JSON with Comments, so comments and trailing commas are not reported as errors. A `.uncutsqlrc.jsonc` configuration is watched like the others.

## 0.11.0

### Minor Changes

- 748eec6: PostgreSQL table, index, inheritance and partition forms are no longer shown as not supported yet: they parse and are modelled.

## 0.10.0

### Minor Changes

- 2cfe38b: SQLite `CREATE TABLE … AS SELECT` is no longer shown as not supported yet: the table gets the typed columns of its query.

## 0.9.0

### Minor Changes

- 15123e3: SQLite schemas now parse every form of the syntax catalog: transactions and savepoints, any `PRAGMA`, `ANALYZE`, `REINDEX`, `VACUUM`, `ATTACH`, `DETACH` and `EXPLAIN`, the new `INSERT`, `UPDATE` and `DELETE` clauses, `ALTER TABLE … DROP COLUMN` with the SQLite 3.53 constraint actions, and `CREATE VIRTUAL TABLE`. A statement that is parsed but not supported yet, an opaque statement, or an unmatched transaction statement is shown as a problem at its statement, and virtual tables appear in the outline.

### Patch Changes

- c526f6d: Schemas are analyzed faster: about 35% on a 200-table SQLite schema and 15–35% on PostgreSQL files.
- 45a120c: Schemas are analyzed faster: about 20% on large SQLite files and 6% on PostgreSQL ones.

## 0.8.0

### Minor Changes

- 57a876c: Migration down files (`NNNNNN.down.sql`, `draft.down.sql`) of a configured project are checked, with completion, against the schema after their up. SQLite files accept `DELETE`, `INSERT … VALUES`, `ON CONFLICT` and `UPDATE … FROM`.

## 0.7.0

### Minor Changes

- d98b448: When the configuration has `mappers`, hovers on tables, columns and `REFERENCES` targets show the types each mapper profile gives them, and the Problems panel lists each profile's problems, prefixed with the profile name. The `uncutsql.hover.mappers` setting chooses the profiles to show.

  Status items show the project's configuration, dialect, mapper profiles and `@uncutsql/cli` version. **UncutSQL: Select Version** switches between the bundled UncutSQL and the one your project installs, stored in the `uncutsql.sdk` setting.

## 0.6.0

### Minor Changes

- 0ef83f8: Migrations are now `NNNNNN.up.sql` / `NNNNNN.down.sql` pairs. The extension skips `*.down.sql` files for schema analysis, even when one is configured as the schema file.

## 0.5.0

### Minor Changes

- c6ee8c6: **Breaking:** Statements in a file are read in order: one that cannot apply is reported in Problems, and completion, Go to Definition, hover and rename follow `ALTER TABLE` and `DROP`. SQLite schema files accept the new statements of `@uncutsql/sqlite`.

  Breaking: in SQLite, the table of a `CREATE INDEX` and the table or view of a `CREATE TRIGGER` must be declared earlier.

### Patch Changes

- 37602ef: While a project file has a syntax error or a statement that cannot apply, project checks are still suspended and rename is still refused, as before. The messages now say the file "has errors" instead of "fails to parse".

## 0.4.0

### Minor Changes

- 59160d5: PostgreSQL comments are supported: the CLI names the commented object when `apply` finds a changed comment, and in the editor go to definition, find references and rename follow `COMMENT ON` targets.
- e7dd32d: PostgreSQL enum types are supported in the editor. They appear in the outline, go to definition and find references work on them, and they can be renamed. Unknown enum labels and unresolved type names are reported as diagnostics.
- 2b1a582: PostgreSQL extensions are supported in the editor. They appear in the outline, and go to definition and find references work from their objects to the extension declaration.
- 2b1a582: PostgreSQL triggers are supported in the editor. They appear in the outline, and navigation and rename work on them.

## 0.3.0

### Minor Changes

- 6328dbe: Completion of table and column names from the whole project, open files or not, at `REFERENCES`, in key lists, in `CREATE INDEX` and, for PostgreSQL, in `ALTER TABLE`. Names are inserted quoted or schema-qualified when the dialect requires it. Dialects without completion support get none, as before.
- 1feeaaf: PostgreSQL projects: Outline lists functions, F12 and hover follow foreign keys to tables declared with `DECLARE EXTERNAL TABLE`, and rename also edits table and column names in `ALTER TABLE` statements. These need the matching `@uncutsql/postgresql` release in your project.

## 0.2.0

### Minor Changes

- 6acfbe7: Add editor features beyond parser errors and Outline:

  - **Hover**: over a foreign key reference, the declaration it resolves to, with its file, line and source line. Over a table or column declaration, how many foreign key references point to it. Unresolved references show no hover.
  - **Project diagnostics**: a warning on each foreign key reference to a table or column that no file declares, and an error on a table or column declared more than once in the project. While any project file has a syntax error, these project checks are suspended, and each open file says which file fails to parse.
  - **Find references** (Shift+F12): lists the foreign key references to a table or column across the project. Uses in indexes, constraints, views and triggers are not listed yet.
  - **Faster navigation**: Go to Definition, hover and references use an in-memory index of the project, kept current as you edit open files and as files change on disk. Nothing is stored between sessions.

- 078bb23: Add **Rename** (F2) for tables and columns in SQLite and PostgreSQL projects. It edits every declaration and reference across project files, open or closed, and quotes the new name when the dialect requires it. Rename is refused, naming the file, while a project file fails to parse or when a view, trigger, `CHECK`, `DEFAULT` or generated expression, or an index expression, contains the same name.

## 0.1.0

### Minor Changes

- 755301a: First release on the VS Code Marketplace and Open VSX: diagnostics, Outline and go-to-definition for `*.uncut.sql` schemas, using the dialect of the project's UncutSQL configuration (SQLite, PostgreSQL and Cloudflare D1 have editor support).
