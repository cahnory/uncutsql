# @uncutsql/mariadb

> [!CAUTION]
> **Experimental.** MariaDB support is a proof of concept, not actively developed.
> UncutSQL focuses on SQLite and PostgreSQL; this package exists to check that the
> architecture holds beyond them. Its coverage is partial, it can lag behind or break between
> releases, and gaps are not prioritized. Do not rely on it for production databases. See
> [Experimental dialects](../../README.md#experimental-dialects).
>
> The CLI loads it only once your configuration accepts it with `"experimentalDialect": "mariadb"`. See
> [Experimental plugins](../../README.md#experimental-plugins).

The MariaDB dialect for [UncutSQL](../../README.md). It reads MariaDB schema files and writes
the migrations that take a database from one schema to the next. It targets **MariaDB 12.3 LTS**,
tested against MariaDB 12.3.4.

To apply those migrations, also install [@uncutsql/mariadb-driver](../mariadb-driver/README.md).

> [!NOTE]
> TypeScript code generation (semantic resolution) is not supported yet: `uncutsql codegen` stops with "Dialect "mariadb" does not support semantic
> schema resolution".

## Setup

```json
{
  "dialect": "@uncutsql/mariadb",
  "driver": "@uncutsql/mariadb-driver",
  "experimentalDialect": "mariadb",
  "experimentalDriver": "mariadb"
}
```

`npx uncutsql init` offers both packages.

## What you can parse and format

The grammar reads and writes the same schema statements as
[@uncutsql/mysql](../mysql/README.md#what-you-can-write-in-a-schema), including `ALTER DATABASE`,
`DROP DATABASE`, `DROP TABLE`, `DROP VIEW`, `RENAME TABLE` and the column, key and constraint
actions of `ALTER TABLE`, with MariaDB's reserved words and character sets. It also reads
`ALTER TABLE … DROP CONSTRAINT name`, which drops a table `CHECK`. Names that MariaDB reserves,
such as `offset` or `returning`, are written in backticks; names that only MySQL reserves, such
as `database` or `stored`, can be bare.

Statements apply as MariaDB applies them, which differs from MySQL here:

- `RENAME TABLE` keeps every constraint name;
- unnamed constraints added by `ALTER TABLE` take the lowest free `CONSTRAINT_<n>` for a
  `CHECK`, and for a foreign key its index name, else the number after the table's highest;
- a column `CHECK` is part of its column: `MODIFY`, `CHANGE` or `DROP COLUMN` removes it, and
  `DROP CONSTRAINT` does not;
- one `ALTER TABLE` may drop a foreign key and add one of the same name;
- `DROP TABLE a, b` is refused when a later table of the list references an earlier one: list
  children first.

`DROP CHECK` is read as in MySQL, but MariaDB itself refuses it: write `DROP CONSTRAINT`.

**Not supported yet** (rejected with a message naming the form):

- `DROP CONSTRAINT` of a foreign key or key: write `DROP FOREIGN KEY`, `DROP INDEX` or
  `DROP PRIMARY KEY`;
- renaming a column that a `CHECK` reads, unless the statement redefines that column;
- the `UUID`, `INET4` and `INET6` types;
- `JSON`: MariaDB stores it as `LONGTEXT COLLATE utf8mb4_bin` with an implicit check. Declare
  that column and a named table `CHECK (JSON_VALID(…))` instead;
- functional key parts such as `INDEX i ((a + 1))`, which MariaDB does not have;
- `CAST(… AS JSON | REAL | YEAR)` and `CAST(… AS FLOAT(p))`, which MariaDB refuses: write
  `CAST(… AS FLOAT)` or `CAST(… AS DOUBLE)`.

As in MySQL, every other statement or `ALTER TABLE` action, data statements included, is not
supported yet.

**Rejected because MariaDB refuses them:**

- `NULL`, `NOT NULL` or `PRIMARY KEY` on a generated column (`AS (…) VIRTUAL | STORED`);
- `CONSTRAINT name` before a column `CHECK`, since MariaDB names a column check after its
  column: declare a named table `CHECK` instead;
- a second `CHECK` on the same column: combine them with `AND`, or use a table `CHECK`.

**Rejected on purpose:** `/*M! … */` comments, whose content MariaDB executes, in addition to
the `/*! … */` version comments and `/*+ … */` hints that the MySQL dialect rejects. `/*m! … */`
is an ordinary comment.

## Schema model

`toDatabaseSchema` maps a parsed schema to UncutSQL's database model, and `fromDatabaseSchema`
writes a model back as statements. They follow
[@uncutsql/mysql's model](../mysql/README.md), with MariaDB's rules:

- **Charsets** `utf8mb4`, `utf8mb3` (`utf8`), `latin1` and `ascii`, with every MariaDB 12.3
  collation of theirs, `uca1400` names included. A charset without `COLLATE` takes MariaDB's
  default: `utf8mb4_uca1400_ai_ci`, `utf8mb3_uca1400_ai_ci`, `latin1_swedish_ci` or
  `ascii_general_ci`, whatever the table's or the database's collation. A `0900` name such as
  `utf8mb4_0900_ai_ci` is kept as written, as MariaDB reports it.
- **Constraint names**: `CHECK` and foreign-key names are unique per table, not per database.
  A foreign key without `CONSTRAINT name` is named by its index name (`FOREIGN KEY fx (…)`), so
  that name counts too.
- **Keys**: a `DESC` key part can serve a foreign key, so no extra key is created for it; a
  prefix key part cannot.
- **Index types**: `USING BTREE | HASH` is accepted before or after the key parts of `UNIQUE`,
  `INDEX` / `KEY` and `CREATE INDEX`. `USING HASH` is kept in the model (`mysql:using`), and
  `fromDatabaseSchema` writes it after the key parts; `USING BTREE` is the default and changes
  nothing. Refused, with a message: `USING HASH` on a `PRIMARY KEY`; `DESC` in a key stored as
  HASH, since MariaDB drops it; and `UNIQUE … USING HASH` on a key short enough for a BTREE,
  since MariaDB turns it into a BTREE at the next `ALTER TABLE` of the table. A unique key with
  a `TEXT` or `BLOB` part without a prefix, or longer than 3072 bytes, is stored as HASH even
  without `USING HASH`, and both spellings compare equal. To measure the length, the key's
  columns need a declared charset (`CHARACTER SET` on the column or the table). A HASH index does
  not serve a foreign key, so MariaDB adds its own index next to it.
- **View characteristics**: `SQL SECURITY INVOKER` and `WITH [CASCADED | LOCAL] CHECK OPTION`
  are kept in the model (`mysql:sqlSecurity`, `mysql:checkOption`), as in MySQL; `SQL SECURITY
  DEFINER` and no check option are the defaults. A change of either one drops and recreates the
  view and its readers. `ALGORITHM`, `DEFINER` and `OR REPLACE` are not supported yet. MariaDB sets the
  definer to the account that runs the migration, so a view with the default `SQL SECURITY
  DEFINER` runs with that account's privileges.

## Migrations

`lowerMigration` turns a migration between two schema models into MariaDB statements, and
`encodeMigration` writes them as a script. Scripts follow
[@uncutsql/mysql's](../mysql/README.md), with MariaDB's forms:

- the script starts with a comment saying that MariaDB commits each statement, so a failed
  apply keeps the statements before it;
- every `CHECK` and foreign key is created with the name MariaDB would give it: a column `CHECK`
  takes its column's name, a table `CHECK` the lowest free `CONSTRAINT_<n>`, a foreign key its
  index name, else a number;
- a removed `CHECK` is dropped with `DROP CONSTRAINT`;
- an index whose type changes is dropped and added again in the table's `ALTER TABLE`, and an
  index that is only renamed keeps its type through `RENAME INDEX`. Adding or removing `USING
  HASH` on a long unique key, which is HASH either way, also recreates it once;
- renaming a table keeps every constraint name;
- each table is dropped with its own `DROP TABLE`;
- converting a `VIRTUAL` generated column to `STORED` or to a plain column, or the reverse, is
  refused: drop the column and add a new one.

Data statements in migrations are not supported yet: `finalize` refuses a draft that holds one,
`generate --draft` needs a schema change, and `generate` refuses a `migrate` answer.

## Use as a library

The package exports `mariadbGrammar()`, its default instance `grammar`, the codecs
(`schema`, `createTable`, `createIndex`, `createView`, `expression`, `query`, …),
`toDatabaseSchema`, `fromDatabaseSchema`, `lowerMigration`, `encodeMigration`,
`canonicalDatabaseSchema` and the `dialect` record. The AST types
are those of `@uncutsql/mysql`. `@uncutsql/mariadb/tokens` exports the comment skipper
`skipMariadbTrivia` and the `trivia` codec. All operations return
[Effect](https://effect.website) values.
