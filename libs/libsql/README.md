# @uncutsql/libsql

> [!CAUTION]
> **Experimental.** libSQL support is a proof of concept, not actively developed.
> UncutSQL focuses on SQLite and PostgreSQL; this package exists to check that the
> architecture holds beyond them. Its coverage is partial, it can lag behind or break between
> releases, and gaps are not prioritized. Do not rely on it for production databases. See
> [Experimental dialects](../../README.md#experimental-dialects).
>
> The CLI loads it only once your configuration accepts it with `"experimentalDialect": "libsql"`. See
> [Experimental plugins](../../README.md#experimental-plugins).

The [libSQL](https://github.com/tursodatabase/libsql) dialect for [UncutSQL](../../README.md).
libSQL is a fork of SQLite, so this package reads the schema files of
[@uncutsql/sqlite](../sqlite/README.md), with libSQL's additions and limits.

To apply those migrations, also install [@uncutsql/libsql-driver](../libsql-driver/README.md);
`npx uncutsql init` offers both packages.

The supported engine is **libSQL 0.9.30**, based on **SQLite 3.45.1**, as shipped by the npm
package `libsql` 0.5.29.

## What you can write in a schema

Everything [@uncutsql/sqlite accepts](../sqlite/README.md#what-you-can-write-in-a-schema), with
these differences.

SQLite's statements are `CREATE TABLE`, `CREATE INDEX`, `CREATE VIEW` and `CREATE TRIGGER`;
`DROP` of those four; `ALTER TABLE … RENAME TO` and `ADD [COLUMN]`; and
`INSERT [OR ROLLBACK] INTO … SELECT`, `UPDATE … SET`, `SELECT`, `BEGIN`, `BEGIN IMMEDIATE`,
`COMMIT` and `PRAGMA foreign_keys`, which change nothing in the schema. They include every
statement `uncutsql generate` writes for libSQL: a migration's script, read after the schema it
starts from, gives the schema it targets, `RANDOM ROWID` and vector columns included. Other
statements are not supported yet.

**libSQL additions:**

- `RANDOM ROWID` as a table option, in any case, alone or with `STRICT` and `WITHOUT ROWID`
  (`CREATE TABLE t (…) STRICT, RANDOM ROWID`). The formatter keeps the order you wrote.
- Vector column types (`F32_BLOB(3)`, …) and vector indexes
  (`CREATE INDEX i ON t (libsql_vector_idx(v))`) are read as SQLite type names and expression
  indexes.

**SQLite forms refused**, because libSQL 0.9.30 runs SQLite 3.45.1, which predates them. Each is
a parse error that names libSQL 0.9.30 (SQLite 3.45.1):

| Form                                                                   | Example                      | Write instead       |
| ---------------------------------------------------------------------- | ---------------------------- | ------------------- |
| Digit separators in a numeric literal (SQLite 3.46)                    | `DEFAULT 1_000`, `a < 1_000` | `1000`              |
| A `RAISE` message that is not a string literal or a name (SQLite 3.47) | `RAISE(ABORT, 'x' \|\| a)`   | `RAISE(ABORT, 'x')` |

A name as the message, such as `RAISE(FAIL, "err")`, is accepted: SQLite 3.45.1 uses the name
itself as the message text.

**Not supported yet:** `ALTER TABLE … ALTER COLUMN` and `CREATE FUNCTION … LANGUAGE wasm`.

**Virtual table modules.** `CREATE VIRTUAL TABLE` is read as SQLite's, and libSQL has only the
modules it ships: `carray`, `dbstat`, `fsdir`, `fts3`, `fts3tokenize`, `fts4`, `fts4aux`, `fts5`,
`fts5vocab`, `generate_series`, `geopoly`, `json_each`, `json_tree`, `rtree`, `rtree_i32`,
`sqlite_dbpage`, `sqlite_stmt` and `vector_top_k`. A migration that needs another module fails when
it is applied, and is rolled back. SQLite 3.45.1 also refuses the FTS5 options `locale` and
`contentless_unindexed` at that point.

## Schema rules

Besides SQLite's rules, a statement is refused, with a message that says what to change, when the
schema as it stands after that statement has:

| Code                                                  | Refused                                                                                                                                                                                                                                                                                                             |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RandomRowidWithoutRowid`, `RandomRowidAutoincrement` | `RANDOM ROWID` with `WITHOUT ROWID`, or with an `AUTOINCREMENT` column.                                                                                                                                                                                                                                             |
| `VectorTypeInStrictTable`                             | A vector type in a `STRICT` table.                                                                                                                                                                                                                                                                                  |
| `VectorIndexKeyParts`, `VectorIndexCollation`         | A vector index with more than one key part, or `COLLATE` on it.                                                                                                                                                                                                                                                     |
| `VectorIndexColumn`, `VectorIndexColumnType`          | A first argument of `libsql_vector_idx` that is not an unqualified column of the indexed table with a vector type. A column the table does not have is `UndeclaredColumn`.                                                                                                                                          |
| `VectorIndexParameter`                                | Another argument that is not a string `'key=value'` with `type=diskann`, `metric=cosine\|l2`, `compress_neighbors=float1bit\|float8\|float16\|floatb16\|float32`, or a number for `alpha`, `search_l`, `insert_l` and `max_neighbors`. Keys and words in any case, no spaces; numeric ranges are checked by libSQL. |
| `ReservedVectorName`                                  | A table, view or index named `<index>_shadow` or `<index>_shadow_idx` after a vector index in its schema, or `libsql_vector_meta_shadow`, in any case.                                                                                                                                                              |

A vector type is one of `FLOAT32`, `F32_BLOB`, `FLOAT64`, `F64_BLOB`, `FLOAT1BIT`, `F1BIT_BLOB`,
`FLOAT8`, `F8_BLOB`, `FLOAT16`, `F16_BLOB`, `FLOATB16` and `FB16_BLOB`, in any case, followed by a
positive dimension in parentheses (`F32_BLOB(3)`, `float32 ( 3 )`).

## Migrations

Migrations follow [@uncutsql/sqlite's script format](../sqlite/README.md). Adding or removing
`RANDOM ROWID` rebuilds the table and keeps its rowids. A table with a vector index is rebuilt
like any other, and its indexes are created again afterward.

As with SQLite, `generate` and `finalize` print a [cost preview](../cli/README.md#cost-preview), and
refuse a write that its column cannot hold or would store altered (see SQLite's
[limits](../sqlite/README.md#how-migrations-are-generated)).

Migrations may hold data statements as SQLite's do: `INSERT`, `UPDATE` and `DELETE` in a draft, and
the `migrate` answer. See [Drafts and data migrations](../cli/README.md#drafts-and-data-migrations).

## Generated types

Vector columns are typed as binary data (their values are BLOBs), whatever SQLite's affinity of
the type name: `FLOAT32(3)` has REAL affinity in SQLite. The element type and the dimension are
not part of the generated type yet.

## Use as a library

```ts
import { Effect } from "effect";

import { schema } from "@uncutsql/libsql";

const statements = Effect.runSync(schema.decode(`CREATE TABLE t (id INTEGER) RANDOM ROWID;`));
const text = Effect.runSync(schema.encode(statements));
```

The package exports `libsqlGrammar()`, which builds an independent grammar, and its default
instance `grammar`, with the codecs `schema`, `createTable` and `expression`. The AST types are
[@uncutsql/sqlite](../sqlite/README.md)'s; a table's `options` may also hold `"RANDOM ROWID"`,
modeled as the option key `sqlite:RANDOM ROWID`.

It also exports `toDatabaseSchema`, `fromDatabaseSchema`, `lowerMigration`, `encodeMigration`,
`resolveSemanticSchema` and the `dialect` record, named `"libsql"`, as
[@uncutsql/sqlite](../sqlite/README.md) does. There is no language service yet. All operations
return [Effect](https://effect.website) values.
