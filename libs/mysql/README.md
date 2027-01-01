# @uncutsql/mysql

> [!CAUTION]
> **Experimental.** MySQL support is a proof of concept, not actively developed.
> UncutSQL focuses on SQLite and PostgreSQL; this package exists to check that the
> architecture holds beyond them. Its coverage is partial, it can lag behind or break between
> releases, and gaps are not prioritized. Do not rely on it for production databases. See
> [Experimental dialects](../../README.md#experimental-dialects).
>
> The CLI loads it only once your configuration accepts it with `"experimentalDialect": "mysql"`. See
> [Experimental plugins](../../README.md#experimental-plugins).

The MySQL dialect for [UncutSQL](../../README.md). It reads your MySQL schema files and writes
the migrations that take a database from one schema to the next. It targets
**MySQL 8.4 LTS**. The [MySQL syntax coverage report](../../docs/syntax-coverage/mysql.md)
measures the dialect's parsed and modelled coverage form by form against the pinned 8.4.13.1 server.

To apply those migrations, also install [@uncutsql/mysql-driver](../mysql-driver/README.md). The
driver also extracts an existing database, [adopts](../mysql-driver/README.md#adopt-an-existing-database)
it, and [compacts](../mysql-driver/README.md#compact-old-migrations) old migrations; see
[Extract an existing database](../mysql-driver/README.md#extract-an-existing-database).

## Setup

```json
{
  "dialect": "@uncutsql/mysql",
  "driver": "@uncutsql/mysql-driver",
  "experimentalDialect": "mysql",
  "experimentalDriver": "mysql"
}
```

`npx uncutsql init` offers both packages.

## What you can write in a schema

Files of a schema directory load in dependency order, not in file-name order.

- **`CREATE DATABASE`** (or `CREATE SCHEMA`), with a character set and collation. Objects can be
  qualified with a declared database; unqualified objects go to the database you connect to.
- **`ALTER DATABASE name`** (or `ALTER SCHEMA`) with a character set, a collation or both, and
  **`DROP DATABASE name`**. Statements apply in order: the database must be declared by an
  earlier statement. Tables created after `ALTER DATABASE` inherit the new defaults; existing
  tables keep theirs. `DROP DATABASE` removes the database's tables and views, and is refused
  while a foreign key of another database references one of its tables.
- **`DROP TABLE a[, b …]`**, **`DROP VIEW a[, b …]`** and **`RENAME TABLE a TO b[, c TO d …]`**.
  Each statement applies whole or not at all, left to right. `DROP TABLE` removes the table's
  indexes and constraints, and is refused while a foreign key of a table outside the statement
  references it. `RENAME TABLE` renames tables only (not views): other tables' foreign keys
  follow, and constraint names starting with `<old>_chk_` or `<old>_ibfk_` take the new
  table's name, as MySQL does. A view is checked when it is created; a later drop or rename of
  what it reads leaves it as written, and MySQL then fails any query on it.
- **`ALTER TABLE name action[, action …]`** with these column actions:
  - `ADD COLUMN`, `MODIFY COLUMN` and `CHANGE COLUMN old` followed by a column definition, each with
    an optional `FIRST` or `AFTER column`;
  - `DROP COLUMN` and `RENAME COLUMN old TO new`;
  - `ALTER COLUMN column SET DEFAULT` (a literal or an `(expression)`) or `DROP DEFAULT`;
  - `DEFAULT CHARACTER SET = … [COLLATE = …]`.

  and these key and constraint actions:
  - `ADD PRIMARY KEY`, `ADD UNIQUE`, `ADD INDEX | KEY name`, `ADD [CONSTRAINT name] CHECK` and
    `ADD [CONSTRAINT name] FOREIGN KEY`;
  - `DROP PRIMARY KEY`, `DROP INDEX | KEY name`, `DROP FOREIGN KEY name`, `DROP CHECK name` and
    `RENAME INDEX | KEY old TO new`.

  Drops name what the table holds before the statement. Unnamed constraints have the names MySQL
  gives them (`<table>_chk_<n>`, `<table>_ibfk_<n>`), and the index MySQL creates for a foreign key
  stays when the key is dropped. Refused: a second primary key; a foreign key whose parent table,
  columns or primary or unique key is missing; dropping an index or key that a foreign key needs
  when no other serves it; dropping a foreign key and adding its name again in one statement.

  The word `COLUMN` is required for column actions. A statement applies whole or not at all, as MySQL applies it:
  actions name columns as they are before the statement, each column once, and `AFTER` names a
  column as it is after it. Dropped columns leave their indexes (an index left empty goes) and
  take the `CHECK`s that read only them. Renames carry into indexes and foreign keys; views keep
  their queries. Refused: dropping a column that a foreign key uses, and dropping or renaming one
  that a generated column, a default expression, a functional key part or another `CHECK` reads,
  unless the statement redefines that column. An index on a dropped or renamed column moves to a
  column that the same statement adds under that name, as in MySQL. A table that had no default
  character set gains one only if the statement redefines its string columns that declare none.
  Renaming the column of an unnamed foreign key whose index MySQL generated is refused: name the
  constraint or declare the index.

- **`CREATE TABLE`** with `ENGINE = InnoDB`, a table character set and collation, and:
  - column attributes `NOT NULL` / `NULL`, `DEFAULT` (a literal, `CURRENT_TIMESTAMP` or an
    `(expression)`), `ON UPDATE CURRENT_TIMESTAMP`, `AUTO_INCREMENT`, `CHECK`, `UNIQUE`,
    `PRIMARY KEY`, `CHARACTER SET` / `COLLATE`, and generated columns
    (`AS (…) VIRTUAL | STORED`);
  - table elements `PRIMARY KEY`, `UNIQUE`, named `INDEX` / `KEY` (including prefix and
    functional key parts), `FOREIGN KEY … REFERENCES table (columns)` with `ON DELETE` /
    `ON UPDATE` actions, and `CHECK`.
- **`CREATE [UNIQUE] INDEX name ON table (…)`.**
- **`USING BTREE`** before or after the key parts of a `PRIMARY KEY`, `UNIQUE`, `INDEX` / `KEY`
  or `CREATE INDEX`. BTREE is the InnoDB default, so it changes nothing in the model. `USING
  HASH` is refused: InnoDB in MySQL builds a BTREE index anyway and does not keep the type.
- **`CREATE VIEW`** with `SELECT` queries: `INNER`, `CROSS`, `LEFT` and `RIGHT` joins, `WHERE`,
  `GROUP BY`, `HAVING`, set operators, `ORDER BY` and `LIMIT`.
- **View characteristics**: `CREATE SQL SECURITY DEFINER | INVOKER VIEW …` and `… WITH
  [CASCADED | LOCAL] CHECK OPTION`. They are formatted as written. A change of either one
  drops and recreates the view and the views that read it, and drift detection compares them.
  `ALGORITHM`, `DEFINER` and `OR REPLACE` are not supported yet. The server sets the definer to the
  account that runs the migration, so a view with the default `SQL SECURITY DEFINER` runs with
  that account's privileges. MySQL refuses `WITH CHECK OPTION` on a view it cannot update
  (error 1368 at apply).

- **`DECLARE EXTERNAL TABLE database.name (…)`**: a table of another database that your files
  reference but do not create, such as
  `DECLARE EXTERNAL TABLE auth.users (id INT NOT NULL, email VARCHAR(10) NOT NULL, PRIMARY KEY (id), UNIQUE (email));`.
  It lists only the columns you rely on (name, type, `NOT NULL`) and `PRIMARY KEY` or `UNIQUE`
  without names. Its database must be one that your files do not create; the database you
  connect to is always managed, so it cannot hold an external table. Foreign keys and views may
  read it. Migrations never create, alter or drop it, and `apply` and `down` check it against the
  server. See [Confirm external objects](../cli/README.md#confirm-external-objects) and
  [Managed schemas](../cli/README.md#managed-schemas): `managedSchemas` lists databases, and the
  database you connect to is not listed.

**Data statements**, checked against the tables as they are at the statement:

- `UPDATE [db.]table [AS alias] SET column = expression, … [WHERE …]`;
- `DELETE FROM [db.]table [WHERE …]`;
- `INSERT INTO [db.]table [(columns)] VALUES (expression, …), …`;
- `TRUNCATE [TABLE] [db.]table`.

Their tables and columns must exist, and a column qualifier must name the table or its alias.
Refused, as MySQL does: a column listed twice by `INSERT`, a row of the wrong width, a value for
a generated column, and `TRUNCATE` of a table that a foreign key of another table references.
Not supported yet: `INSERT` into a table with a `CHECK`, a column qualified by a database when
the table is written without one, and every other form of these statements (several tables,
modifiers such as `IGNORE`, `PARTITION`, `ORDER BY`, `LIMIT`, `USING`, `INSERT … SELECT` or
`SET`, `DEFAULT` as a value, `ON DUPLICATE KEY UPDATE`, row aliases, `RETURNING`, `WITH`).

**Types.** Integers (`tinyint` to `bigint`, optionally `UNSIGNED`), `boolean`, `decimal`,
`float`, `double`, `date`, `year`, `time`, `datetime`, `timestamp`, `char`, `varchar`,
`binary`, `varbinary`, the `text` and `blob` families, `enum`, `set` and `json`. As in MySQL,
trailing spaces of `enum` and `set` members are deleted.

**Not supported yet** (rejected with a message naming the form): other `ALTER TABLE` actions
(`DROP CONSTRAINT`, table renames and options), `ADD`, `DROP` and the like without
`COLUMN`, other `ALTER`, `DROP` and `RENAME` statements, `IF EXISTS` on a `DROP`, `DROP … CASCADE | RESTRICT`,
renaming a view, `ALTER DATABASE` without a name, the `bit` and spatial types,
other storage engines, partitions, `FULLTEXT` and `SPATIAL` indexes, temporary tables,
`CREATE TABLE … LIKE / SELECT`, triggers, procedures, functions and events. Every other statement
not listed above is not supported yet.

**Rejected on purpose**, because accepting them would change what the schema means:

- inline `REFERENCES` on a column, which MySQL silently ignores: write a `FOREIGN KEY` table
  constraint instead;
- unnamed `INDEX` / `KEY` definitions, whose names the server picks: give each index a name
  so that it stays stable across migrations;
- deprecated type forms such as `int(11)`, `tinyint(1)` or `ZEROFILL`: write `int`,
  `tinyint` or `boolean`;
- `"double-quoted"` text, which is a string or a name depending on `ANSI_QUOTES`: use backticks
  for names and single quotes for strings;
- `/*! … */` version comments, whose content MySQL executes: write the statement itself.

Names keep the spelling you wrote. `uncutsql format` writes them bare when possible, otherwise
in backticks.

## How migrations are generated

Changes are made in place with `ALTER TABLE`, one statement per table where possible: adding,
dropping, renaming, modifying and moving columns (`FIRST` / `AFTER`), indexes, primary keys,
`CHECK` and foreign keys, and character set changes. Tables are renamed with `RENAME TABLE`.
`generate` and `finalize`
print what a migration may cost on a database that holds data
([Cost preview](../cli/README.md#cost-preview)). Views over changed tables are recreated. Every `CHECK` and foreign key gets an explicit name,
and the index that InnoDB needs for each foreign key is declared explicitly, so the database
ends up exactly as described.

> [!IMPORTANT]
> MySQL commits each DDL statement on its own, so a migration cannot be rolled back as a
> whole if one of its statements fails. The driver records how far it got and resumes at the
> failed statement on the next `apply`. See
> [When a migration fails](../mysql-driver/README.md#when-a-migration-fails).

Changing a column's type asks what to do with values that cannot convert and values that would
lose information, when the change can do either. The script checks them with `CHECK` constraints
before any change, so a failing check applies nothing. `generate` refuses, and writes nothing:

- a change that can fail or lose on an `AUTO_INCREMENT` column, or on a foreign-key column with
  `ON DELETE SET NULL | SET DEFAULT` or `ON UPDATE CASCADE | SET NULL | SET DEFAULT`, where MySQL
  accepts no `CHECK`;
- `TIMESTAMP` to or from another type (it reads the session `time_zone`: convert with
  `CONVERT_TZ`), and `TIME` to `DATE`, `DATETIME` or `TIMESTAMP` (it reads the current date);
- a number to or from `ENUM` or `SET`, and dates and times to or from numbers or `YEAR`;
- anything but text to or from `ENUM`, `SET` or `JSON`, and anything but text or binary to or
  from `BINARY`, `VARBINARY` and the blob types;
- binary to text, unless the text column is declared `latin1`.

A text converts to a date or time only from a `YYYY-MM-DD` (and `HH:MM:SS`) spelling; other
spellings MySQL accepts, such as `20200102` or `2020/01/02`, count as values that do not convert.
On a `TIMESTAMP` losing fractional digits, `accept_loss` lets the migration fail on a value within
the last half second of the type's range.

A change that can fail may be answered with a fallback: the script writes it into the values that
do not convert. The literal must be a value of the new type, written as MySQL writes it. When the old
type holds it too, an `UPDATE` writes it before the column is converted; otherwise the script adds
the new column, fills it and drops the old one (`-- Expand`, `-- Contract`), with nothing for you to
write. A `DECIMAL` with decimals changed to an unsigned integer or `YEAR`, and a non-ASCII literal
between a text and a binary type, require a literal that the old type holds.

For a refused change, add a column of the new type, fill it with an `UPDATE` in a draft, then drop
the old one.

Warnings at the top of the generated file flag data loss, rows that may fail a new constraint,
and `AUTO_INCREMENT` effects. Removing or renaming a table or
column needs your [explicit decision](../cli/README.md#review-removals-and-renames).

Migrations may hold the data statements above: write them in a draft, then `finalize`
([Drafts and data migrations](../cli/README.md#drafts-and-data-migrations)). A `migrate` answer
writes a draft in [expand, fill and contract](../cli/README.md#migrate-expand-fill-and-contract),
where the MySQL differences and limits are listed. Not supported yet:

- filling from a removed table: it takes `INSERT … SELECT`, so `finalize` refuses a draft whose
  removed table is answered `migrate`;
- a write that MySQL may store altered without an error: `finalize` refuses it and says what the
  server does. Write the conversion (`CAST(n + 1 AS SIGNED)` rather than `n + 1`), and give a
  date-time written into a `TIMESTAMP` its offset (`'2026-01-01 00:00:00+00:00'`). A value that is
  not a literal cannot yet be written into a `TIMESTAMP`, and an omitted column with an expression
  default is refused too.

## Good to know

- Two non-ASCII column names that differ only by accents (`é` and `e`) are the same name for
  MySQL. UncutSQL does not detect this; the server rejects the migration.
- A table or column with no character set declared at its level or above uses the defaults of
  the database you connect to.
- MySQL reports an `enum` or `set` member containing a character outside the Basic Multilingual
  Plane, such as an emoji, with `?` in its catalog, so comparison with a live database does not
  see the real label.

## Code generation

`uncutsql codegen` works with this dialect. Match the mapper profile to what `mysql2`
returns: `TINYINT(1)` as a number, `DECIMAL` as a string, and `BIGINT` as an imprecise number
unless `supportBigNumbers` is set. `enum` columns generate
[literal unions](../../docs/codegen.md#enum-columns). The [code generation guide](../../docs/codegen.md#mysql) has
the settings to copy.

## Editor support

The [VS Code extension](../../apps/vscode/README.md) gives diagnostics, completion, rename,
outline, go to definition, find references and hovers, and with `mappers` configured it shows the
types each mapper gives, for a project configured with this dialect and
`"experimentalDialect": "mysql"`. Rename is refused when a view, `CHECK`, `DEFAULT`, generated
column or functional index expression uses the name.

## Use as a library

The package exports the codecs (`schema`, `createTable`, `createIndex`, `createView`,
`expression`, `query`, …) and the `dialect` object used by the CLI. All operations return
[Effect](https://effect.website) values. See [DEVELOPMENT.md](DEVELOPMENT.md) for the exact
grammar and the migration script format.

`languageService` (also at `@uncutsql/mysql/language-service`) analyzes and completes schema files
and reads new table and column names for rename. Its analysis lists the names that views, `CHECK`,
`DEFAULT`, generated column and functional index expressions use: rename cannot edit those.
