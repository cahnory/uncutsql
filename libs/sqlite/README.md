# @uncutsql/sqlite

The SQLite dialect for [UncutSQL](../../README.md). It reads your SQLite schema files, and
writes the SQLite migrations that take a database from one schema to the next.

To apply those migrations, also install [@uncutsql/sqlite-driver](../sqlite-driver/README.md).

## Install

```sh
npm install --save-dev @uncutsql/cli @uncutsql/sqlite @uncutsql/sqlite-driver
npx uncutsql init
```

Or select it in an existing configuration:

```json
{
  "dialect": "@uncutsql/sqlite",
  "driver": "@uncutsql/sqlite-driver"
}
```

## What you can write in a schema

Schema files contain these statements, applied in the order they are written (several files in
their combined order). Every statement has one class, and the class sets its effect:

| Class                   | Statements                                                                                 | Effect on the schema                                                                                                                                                                   |
| ----------------------- | ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Structural              | `CREATE` (`VIRTUAL TABLE` included), `ALTER TABLE`, `DROP`                                 | Changes the schema, as described below                                                                                                                                                 |
| Data                    | `INSERT`, `REPLACE`, `UPDATE`, `DELETE`, queries                                           | None in a schema file; checked against the schema at that point. Migrations run them as data steps                                                                                     |
| Session and transaction | `BEGIN`, `COMMIT`, `END`, `ROLLBACK`, `SAVEPOINT`, `RELEASE`, `PRAGMA`, `ATTACH`, `DETACH` | Savepoints and rollbacks restore the schema, not the attachments; `ATTACH` and `DETACH` are checked in replay, and attached content is opaque; a pragma has no effect, except as noted |
| Operational             | `ANALYZE`, `REINDEX`, `VACUUM`, `EXPLAIN`                                                  | None; the names they use must exist. `VACUUM` cannot run in a migration transaction and is refused                                                                                     |
| Opaque                  | `PRAGMA writable_schema`                                                                   | Refused: write the statements directly                                                                                                                                                 |
| Not modelled yet        | `PRAGMA legacy_alter_table` on                                                             | Refused: not supported yet                                                                                                                                                             |

A refused statement fails at its file and statement number (the editor marks the statement). A statement the parser does not read yet is
a parse error at its position.

**Structural statements:**

- **`CREATE TABLE`**, with column types, `PRIMARY KEY` (with `AUTOINCREMENT`), `NOT NULL`,
  `UNIQUE`, `DEFAULT`, `CHECK`, `COLLATE`, `REFERENCES` / `FOREIGN KEY` with their actions and
  deferrability, generated columns (`GENERATED ALWAYS AS (…) VIRTUAL | STORED`), named
  constraints, `ON CONFLICT` clauses, and the `STRICT` and `WITHOUT ROWID` options.
  `TEMP` tables are accepted. `IF NOT EXISTS`, on tables, indexes, views and triggers, has no
  effect when an equal object already exists (names compared as written); it is refused
  (`IgnoredIfNotExists`) when the existing object differs or is of another kind.
- **`CREATE INDEX`**, including `UNIQUE`, expression and partial (`WHERE`) indexes.
- **`CREATE VIEW`**, with `SELECT` and `VALUES` queries: joins, subqueries, compound queries,
  window functions and `WITH` / recursive CTEs.
- **`CREATE TRIGGER`** on tables and views, with `SELECT`, `INSERT`, `UPDATE` and `DELETE`
  actions.
- **`DROP TABLE`**, **`DROP INDEX`**, **`DROP VIEW`** and **`DROP TRIGGER`**, one name each, with
  an optional schema and `IF EXISTS`. Dropping a table removes its indexes and triggers; dropping
  a view removes its triggers.
- **`ALTER TABLE [schema.]t RENAME TO n`**. As in SQLite, other tables' foreign keys, indexes,
  views and triggers follow the new name. It is refused while a view or trigger of the table's
  schema, or a `temp` one, reads a table that does not exist at that point, including through
  `x IN t` on the renamed table.
- **`ALTER TABLE [schema.]t RENAME [COLUMN] a TO b`**, read in schema files as in migrations. As
  in SQLite, these follow the new name: the table's checks, generated columns and keys, its indexes
  (partial `WHERE` included), foreign keys of any table that reference the column, and the views
  and triggers that read or write it. It is refused while a view or trigger of the table's schema,
  or a `temp` one, does not resolve before or after the rename. Some renames that SQLite accepts
  are refused too, naming the view or trigger, because their result cannot be predicted: a view
  column without `AS` computed from the column (`a + 1`), a `NATURAL` or `USING` join on it, and a
  source with unknown columns (a table-valued function or recursive query). Renaming from or to
  `rowid`, `_rowid_` or `oid` (except in `WITHOUT ROWID` tables), or from a column named `true` or
  `false`, is also refused. SQLite 3.53 accepts a rename to an alias and 3.54 refuses it, so the
  conservative refusal applies on every version. `uncutsql generate` writes this statement only in the expand step of a
  `migrate` draft (see below).
- **`ALTER TABLE [schema.]t ADD [COLUMN] <column definition>`**. As in SQLite, the new column
  cannot be `PRIMARY KEY`, `UNIQUE`, a stored generated column, or `NOT NULL` without a non-NULL
  default.
- **`ALTER TABLE [schema.]t DROP [COLUMN] a`**, with SQLite's refusals: a `PRIMARY KEY` or `UNIQUE`
  column, the last column that is not generated, and a column that an index, a `CHECK`, a table
  `FOREIGN KEY`, a generated column, a view or a trigger uses. Dropping `rowid`, `_rowid_` or `oid`
  (except in `WITHOUT ROWID` tables) is refused too. As in SQLite, the column's own constraints go
  with it, and a foreign key that references it, an `UPDATE OF` list or the columns a trigger inserts
  or assigns do not prevent the drop. `uncutsql generate` does not write this statement.
- **`ALTER TABLE [schema.]t ADD [CONSTRAINT n] CHECK (…) [ON CONFLICT …]`**,
  **`… DROP CONSTRAINT n`**, **`… ALTER [COLUMN] a SET NOT NULL [ON CONFLICT …]`** and
  **`… ALTER [COLUMN] a DROP NOT NULL`** (SQLite 3.53), with SQLite's refusals: an added name that a
  constraint of the table already has; a `CHECK` with an undeclared column, a subquery, a parameter,
  an aggregate, a window function or `RAISE`; and dropping a missing, `PRIMARY KEY` or `UNIQUE`
  constraint. Dropping a column `REFERENCES` or table `FOREIGN KEY` constraint is refused too:
  SQLite 3.53 refuses it and 3.54 accepts it, so static replay stays conservative on every version.
  As in SQLite, dropping the name of a `DEFAULT`, `COLLATE` or generated column keeps
  the constraint. Existing rows are not checked. `uncutsql generate` does not write these statements.
  **Session and transaction statements:**

- **`BEGIN [DEFERRED | IMMEDIATE | EXCLUSIVE]`**, **`COMMIT`** or **`END`**, **`ROLLBACK [TO name]`**,
  **`SAVEPOINT name`** and **`RELEASE name`**. `ROLLBACK` undoes the schema changes made since the
  matching `BEGIN`; `ROLLBACK TO` undoes those made since the savepoint of that name, which stays
  open; `RELEASE` drops a savepoint and those after it. A `SAVEPOINT` outside a transaction opens
  one, which the `RELEASE` of that savepoint closes. `COMMIT` and `END` have no effect on the schema.
  A statement with no matching transaction or savepoint in its file, or a `BEGIN` inside
  a transaction, is an error (`UnmatchedTransaction`). In a file with `BEGIN … COMMIT`, a `PRAGMA foreign_keys` inside the
  transaction (`PragmaInTransaction`, SQLite ignores it there) and a data statement outside it
  (`DataStatementOutsideTransaction`) are errors.
- **`PRAGMA [schema.]name`**, **`… = value`** and **`…(value)`**, for any name. Pragmas have no effect
  on the schema, with two refusals: turning `legacy_alter_table` on is not supported yet
  (`NotModelledYet`, since it changes how a later rename reads), and `writable_schema` is refused
  (`OpaqueStatement`): write the statements directly. A migration can still run only the pragmas that
  its driver allows.

**Operational and environment statements:**

- **`ANALYZE`**, **`REINDEX`** and **`VACUUM [schema] [INTO file]`** have no effect on the schema, but
  what they name must exist at that point: a table, view or index (or `main` / `temp` for `ANALYZE`,
  a built-in collation or `EXPRESSIONS` for `REINDEX`), and `main` or `temp` for `VACUUM`. `VACUUM`
  cannot run inside a migration transaction, so the driver refuses a migration that contains it
  before anything runs.
- **`EXPLAIN [QUERY PLAN] statement`** checks the statement as written and applies none of its effect.
- **`ATTACH`** and **`DETACH`** are checked as SQLite checks them, and the statements that name
  an attached database apply to the objects your script creates there. An attachment lasts to the
  end of its file, so a `temp` view or trigger that reads it must be dropped first. Attached
  objects never reach the schema. The content of an attached database is opaque: `aux.name` that
  your script did not create is accepted with any column, until you drop or rename it. The SQLite
  driver still refuses to run both. Three limits:
  - an object the script did not create is not seen, so a creation that collides with it
    (`IF NOT EXISTS` included) or a read of a column it lacks passes the check and fails at run time;
  - while a database is attached, a name without a schema that resolves nowhere is refused as not
    supported yet: qualify names of attached databases.
  - a parenthesised subquery as the schema name, as in `ATTACH 'f.db' AS (SELECT 'a')` or
    `DETACH (SELECT 'aux')`, does not parse yet, although SQLite runs it.

#### Virtual tables

`CREATE VIRTUAL TABLE` (FTS5, R-Tree or any other module) declares a virtual table.

- For the modules below, the arguments are checked with SQLite's messages, and columns are known:
  an undeclared column is refused, `*` and `INSERT` without a column list leave hidden columns out,
  and the editor lists the visible ones. Written SQL uses a canonical spelling of the arguments,
  without what SQLite ignores.

  | Module               | Columns (hidden in brackets)                                                                              |
  | -------------------- | --------------------------------------------------------------------------------------------------------- |
  | `fts5`               | the declared ones, [`<table>`], [`rank`]                                                                  |
  | `fts3`, `fts4`       | the declared ones (`content` without any), [`<table>`], [`docid`], [`__langid` or the `languageid=` name] |
  | `fts5vocab`          | those of its type (`row`, `col`, `instance`)                                                              |
  | `fts4aux`            | `term`, `col`, `documents`, `occurrences`, [`languageid`]                                                 |
  | `fts3tokenize`       | `input`, `token`, `start`, `end`, `position`                                                              |
  | `rtree`, `rtree_i32` | `id`, the coordinates, the auxiliary ones                                                                 |
  | `geopoly`            | `_shape`, the auxiliary ones                                                                              |
  | `dbstat`             | its ten statistics, [`schema`], [`aggregate`]                                                             |

- FTS5 column names, options and built-in tokenizers (`unicode61`, `ascii`, `porter`, `trigram`)
  are read, and the hidden `<table>` and `rank` columns are known.
- FTS3 and FTS4 ignore column types. An `fts4` table with `content=` and no column takes the columns
  of that source, which must exist at creation.
- External content (`content=`, `content_rowid=`): every read and write of the FTS table needs the
  source (a table, view or virtual table of the same schema) with the table's columns and the rowid
  column (`rowid` by default; the `languageid=` column too). While the FTS table exists, you cannot
  drop or rename the source, nor drop or rename one of these columns (table rebuilds included):
  SQLite would accept it and break the table. Drop the FTS table first, change the source, then
  create the FTS table again and run `INSERT INTO <table>(<table>) VALUES ('rebuild')`. SQLite also
  accepts some statements over a missing source, such as an FTS5 `INSERT` or `MATCH`: they are
  refused.
- For other modules, the arguments are kept as written and the columns are not known: any column
  name is accepted.
- Reads: an R*Tree `id` is an integer and its coordinates 32-bit floats or integers; FTS and
  auxiliary columns hold any value.
- Writes: `INSERT`, `UPDATE` and `DELETE` are checked as on a table. Refused with SQLite's message:
  upsert, `UPDATE … RETURNING`, `DELETE … RETURNING`, and on a contentless table what SQLite
  refuses (`DELETE` and `UPDATE` of indexed columns; `contentless_delete=1` takes a `DELETE` and an
  `UPDATE` of all indexed columns; `fts4` none). These are refused even if no row would match. An
  `INSERT` that gives the column named as the table a value is an FTS command and writes no row.
- Writes to an R*Tree: SQLite converts silently what `id` and the coordinates cannot hold, so a
  migration is refused (`NoFitGuard`, `NeverFits`, `AlteredLiteral`) unless each value provably
  fits: an integer `id`; a 32-bit float (`rtree`) or integer (`rtree_i32`) coordinate. Literals
  that fit, and copies between R*Tree columns of the same kind, pass. A `NULL` coordinate (an
  omitted one too) is refused, as SQLite stores 0. No `CAST` proves a float, and no guard is
  written: a value read from an ordinary table cannot be written into a coordinate.
- Full-text queries are read as SQLite runs them: `MATCH` on a table or column, `rank MATCH`,
  `table = …` (`fts5`), the call form `FROM f(…)` (at most one argument per hidden column) and
  `bm25`, `highlight`, `snippet`, `matchinfo`, `offsets` and `optimize`. `MATCH` or one of these
  functions on anything else is refused with SQLite's message, wherever replay knows every
  source; SQLite itself fails only once a row is evaluated.
- In a contentless `fts5` table, a column that is not stored reads `NULL`. A contentless `fts4`
  table is only read through `MATCH`, without its declared columns, `snippet` or `offsets`
  (`SQL logic error`).
- `dbstat`, `fts5vocab`, `fts4aux` and `fts3tokenize` are read-only: `INSERT`, `UPDATE` and
  `DELETE` are refused. The FTS table that `fts5vocab` or `fts4aux` names must exist when the table
  is read, not when it is created.

- `DROP TABLE` drops it. `ALTER TABLE … RENAME TO` works for the modules SQLite ships.
- Other `ALTER TABLE` forms, `CREATE INDEX` and `CREATE TRIGGER` on it are refused, as SQLite
  refuses them.
- `uncutsql generate` adds, renames (for the modules SQLite ships) and drops virtual tables. A changed
  one is dropped and created again, never silently: it asks what happens to the rows.
  - `drop`, `drop_if_empty` and `migrate` work as for a table. With `migrate`, fill the new table from
    the old one, which the draft names (`__uncutsql_old_<name>` when the name is reused). A module
    UncutSQL does not know cannot be renamed, so a changed table of such a module cannot be migrated.
  - `copy` copies the rows and their rowids. It is offered when both modules are known and writable,
    every visible column is kept, every new column accepts `NULL`, an `fts4` `languageid` column is
    kept, and neither side is contentless or has external content. It is not offered for `fts5` with
    `locale=1`, `geopoly` with a `HIDDEN` column, a column named `rowid`, or a change into `rtree`,
    `rtree_i32` or `geopoly` from another family.
  - A copy between `rtree` and `rtree_i32`, or of an auxiliary column into a coordinate, is guarded:
    if SQLite would convert any value, the migration aborts and changes nothing.
  - An FTS table with external content (`content=`) can be answered `rebuild`, which re-reads its
    source. Such a table is also recreated when its source is rebuilt, renamed or removed.
  - A read-only module (`dbstat`, `fts5vocab`, `fts4aux`, `fts3tokenize`) asks nothing.
  - A recreated table loses the settings written by FTS commands (`rank`, `automerge` …).
- A rebuild that would take the source of an external-content table without recreating that table
  (D1's rebuild of referencing tables) is refused as `UnsupportedRowCopy`.

The shadow tables of the modules SQLite ships are checked as SQLite's defensive mode does (on by
default in node:sqlite on Node 24, absent on Node 22):

- while the virtual table exists, no table, view, index, trigger or virtual table may take a
  reserved name (`<name>_node`, `<name>_data` …), and a virtual table is refused when a shadow
  table it creates has a taken name;
- a shadow table may be read, but not dropped, altered, written or given a trigger. A table of
  yours that has a reserved name the module does not create stays in your schema, with the same
  protection;
- as in SQLite, `DROP TABLE` of an FTS3 or FTS4 table also drops your `<name>_docsize` and
  `<name>_stat` tables.

Known limits:

- `CREATE INDEX` on a shadow table, which SQLite accepts, is not supported yet.
- FTS3, FTS4 and FTS5 tokenizers that your application registers are refused ("unknown tokenizer",
  "no such tokenizer").
- The columns of an `fts4` table stay unknown when they come from a source whose columns are not
  known, or from a view of an attached database.
- A line break or comment inside one FTS5 argument (between a name and `UNINDEXED` or `=`), which
  SQLite refuses, is accepted.
- A table constraint in the arguments of `geopoly`, which SQLite accepts, is not supported yet.
- `fts3tokenize` accepts SQLite's own tokenizers only (`simple`, `porter`, `unicode61`): one that
  your application registers is refused.
- A ranking or auxiliary function that your application registers is not checked.
- A foreign key whose parent is a virtual table is accepted, as SQLite creates it, although SQLite
  then refuses writes to the child ("foreign key mismatch").
- The shadow tables of other modules are not known: nothing is reserved or protected, and reading
  one is refused.
- A table named `<name>_stat` before an FTS4 table `<name>` is refused, although SQLite takes it
  over as the shadow table.
- The `<name>_stat` table that an FTS3 `automerge` command creates is not followed: reading it is
  refused.

The table of a `CREATE INDEX`, the table or view of a `CREATE TRIGGER` and the target of a `DROP`
or `ALTER TABLE` must be declared by an earlier statement; in a schema directory, which is read in sorted path
order, that is the same file or an earlier one. A `DROP` of a missing object is an error unless it
says `IF EXISTS`, and so is a `DROP` of an object of another kind (`DROP TABLE` on a view).

Foreign-key parents and the contents of views and trigger bodies may be declared later. They may
also name an object that is dropped: it is an error, reported at the statement that holds the
name, only if nothing of that name is declared at the end.

Expressions cover what defaults, checks, generated columns and views commonly use: arithmetic
and comparison operators, function calls (including aggregates with `FILTER` and `OVER`),
`CASE`, `CAST`, `IN`, `BETWEEN`, `LIKE` / `GLOB`, `EXISTS`, JSON `->` / `->>`, `COLLATE` and
row values.

The data statements **`INSERT [OR <verb>] INTO`** and **`REPLACE INTO`** `… [AS alias] [(columns)]`
with a query or `DEFAULT VALUES`, any number of `ON CONFLICT [(columns) [WHERE …]] DO NOTHING | DO
UPDATE SET … [WHERE …]` clauses (`SET` also takes `(columns) = row value`), `RETURNING` and a
`WITH` before them, **`UPDATE [OR <verb>] … SET … [FROM …] [WHERE …]`** and **`DELETE FROM …
[WHERE …]`** (both with `AS alias`, `INDEXED BY` / `NOT INDEXED`, `RETURNING` and `WITH`) and
queries (**`SELECT`**, **`VALUES`**, **`WITH`**) are accepted and checked. In a schema file they have no effect: migrations and code
generation never run them. In a migration [draft](../cli/README.md#drafts-and-data-migrations), they
are the data steps that `finalize` checks and `apply` runs. Every table and column they name, including those
of a view they read and `excluded.<column>` in `DO UPDATE`, must exist at that point (`UndeclaredTable`, `UndeclaredColumn`, or
`UndeclaredIndex` after `INDEXED BY`). `sqlite_schema`, `temp.sqlite_schema`, `sqlite_sequence`
(once a table of that schema has used `AUTOINCREMENT`) and `pragma_foreign_key_check(…)` exist too. A
double-quoted name that matches no column is an error, although SQLite would read it as a string.
Rows, values and types are not checked.

`finalize` does not model the values an insert takes from a `WITH` query, so it refuses one that
writes a column whose type could alter them, with or without `CAST`: write such an insert without
`WITH`. Trigger bodies take `INSERT`, `REPLACE` and upserts, `UPDATE` and `DELETE`, without a table
alias, row-value `SET` or `UPDATE … FROM`.

These statements include everything `uncutsql generate` writes for SQLite, table rebuilds and
drop guards included: a migration's up script, read after the schema it starts from, gives the
schema it targets.

**Not modelled yet.** `CREATE TABLE … AS SELECT` declares the table with the columns and declared
types SQLite gives it; a column whose name or type only the engine can tell (a compound query whose
queries differ in type, a `rowid`, a table-valued function) is refused as not supported yet, and
writing the table with explicit columns avoids it. Turning `legacy_alter_table` on is refused the
same way.

**Writing tips**

- Quote reserved words used as names: `"order"`, not `order`. Most non-reserved keywords work
  bare, as in SQLite.
- Prefer `STRICT` tables. SQLite lets an ordinary table store a value of any type in any
  column, and code generation then has to trust the declared types.
- `uncutsql format` prints the canonical form: double-quoted names, upper-case keywords, no
  comments. Type names keep your spelling, since SQLite derives column affinity from it. Your
  files are never rewritten.

## How migrations are generated

- New tables, indexes, views and triggers are created; removed ones are dropped, children
  before parents.
- A column is added with `ALTER TABLE … ADD COLUMN` when SQLite allows it.
- Any other change to a table (changing, reordering or removing a column, changing a
  constraint or a table option) **rebuilds the table**: create the new table, copy the rows,
  drop the old table, rename the new one, and recreate its indexes, the views that depend on
  it and their triggers. Row IDs and `AUTOINCREMENT` counters are preserved.
- A table rename uses `ALTER TABLE … RENAME TO`; a column rename copies the column during a
  rebuild.
- A `migrate` answer lays the draft out as
  [expand, fill and contract](../cli/README.md#migrate-expand-fill-and-contract). Expand adds the
  new columns and tables, renames kept columns in place with `ALTER TABLE … RENAME COLUMN`, and
  renames a migrated column or table whose name the new schema reuses to `__uncutsql_old_<name>`.
  After your fill, contract rebuilds the table with its final constraints, dropping the old
  columns, and drops removed tables.

Every migration runs in a single transaction. A rebuild disables foreign keys first, checks
them before committing, and turns them back on: `@uncutsql/sqlite-driver` handles this for you.
If existing rows do not satisfy the new constraints or types, the migration fails and is rolled
back; rows are never skipped or replaced to make it succeed.

`finalize`, and `generate` when it writes a migration rather than a draft, print a
[cost preview](../cli/README.md#cost-preview) of the up file:
table rebuilds, rows possibly written, validation scans, index builds, the database write lock held
until commit, and the triggers that fire.

**Limits**

- Removing a table or column, or reading it as a rename, needs your
  [explicit decision](../cli/README.md#review-removals-and-renames). Renames are never
  guessed. To transform data, answer `migrate` or edit a
  [draft](../cli/README.md#drafts-and-data-migrations).
- Turning an existing column into a generated column is refused, because its stored values
  would be lost.
- Declared type changes that may lose information or fail conversion require explicit decisions
  during generation. Choosing the loss guard stops the migration before copying if a convertible
  value would lose precision or change its spelling. Accepting loss allows those conversions.
  Generation refuses a change to a TEXT-affinity type if the source can hold BLOBs.
  This includes columns in non-STRICT tables.
  When using the dialect API, pass `dialect.typeChange` to `resolveMigrationDecisions`.
  Lowering rejects migrations with missing type-change answers.
- `generate`, `finalize` and `rebase` refuse a write whose value can never fit its column, such as
  `'abc'` into a `STRICT` `INTEGER` column (`NeverFits`). They also refuse a text literal or default
  that a numeric column would store as a differently spelled number, such as `'0012'` (stored as
  `12`, `AlteredLiteral`), and a value that the column's affinity may alter without a trace, such as
  a `TEXT` column copied into a `NUMERIC` one. Write that conversion with `CAST` to accept it.
- A database object that the schema does not declare (an index, view or trigger created by
  hand) blocks a rebuild that would affect it, rather than being silently dropped.

## Editor support

The [UncutSQL VS Code extension](../../apps/vscode/README.md) uses this package by default:
syntax errors in Problems, tables, columns, indexes and views in the Outline, and go to
definition from `REFERENCES`. Statements are read in order: a statement that cannot apply (for
example a second `DROP TABLE`) is reported in Problems, and completion, go to definition and
rename follow `ALTER TABLE` and `DROP`. Statements on objects that the file never declares are
only checked by the CLI. A migration down file (`NNNNNN.down.sql`, `draft.down.sql`) is checked,
with completion, against the schema after its up.

## Code generation

The dialect provides the column facts that `uncutsql codegen` uses: types, nullability,
defaults, generated columns, keys and foreign keys. Views are reported and skipped. See the
[code generation guide](../../docs/codegen.md).

Virtual tables of known modules are typed as tables, the read-only modules (`dbstat`, `fts5vocab`,
`fts4aux`, `fts3tokenize`) as read-only ones. Hidden columns, `rowid` and `rank` are in no row,
insert or update type. Virtual tables of other modules are reported and skipped.

Generated `insert` and `update` schemas check on writes only:

- A `VARCHAR(n)`, `CHARACTER(n)` or `NVARCHAR(n)` column with a positive length refuses text
  longer than `n` code points. SQLite itself would store it, and rows already longer still read.
  `NUMERIC(p, s)` modifiers are not checked.
- `NaN` is never accepted. `Infinity` and `-Infinity` are accepted only in `REAL` and `NUMERIC`
  columns.
- An `INTEGER` column read as a `number` accepts only safe integers (beyond 2^53 − 1 they lose
  precision). Use `"runtime": "bigint"` for the full 64-bit range.

## Use as a library

All operations return [Effect](https://effect.website) values.

```ts
import { Effect } from "effect";

import * as Sqlite from "@uncutsql/sqlite";

const statements = await Effect.runPromise(
  Sqlite.schema.decode(`create table users (id integer primary key, name text not null)`),
);
const sql = await Effect.runPromise(Sqlite.schema.encode(statements));
// CREATE TABLE "users" ("id" integer PRIMARY KEY, "name" text NOT NULL);
```

`schema`, `createTable`, `sqlQuery` and `sqlExpression` each decode SQL to a typed syntax tree
and encode it back to canonical SQL. Parse errors carry the line, column and expected tokens.
The package also exports the `dialect` object used by the CLI. See
[DEVELOPMENT.md](DEVELOPMENT.md) for the full syntax checklist and API details.
