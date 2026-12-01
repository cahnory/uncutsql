# @uncutsql/libsql

The [libSQL](https://github.com/tursodatabase/libsql) dialect for [UncutSQL](../../README.md).
libSQL is a fork of SQLite, so this package reads the schema files of
[@uncutsql/sqlite](../sqlite/README.md), with libSQL's additions and limits.

> [!NOTE]
> This package is not published on npm yet, and it only provides the grammar for now: the schema
> model, migrations and the driver `@uncutsql/libsql-driver` do not exist yet. Until it is
> published, build it from the [repository](../../CONTRIBUTING.md).

The supported engine is **libSQL 0.9.30**, based on **SQLite 3.45.1**, as shipped by the npm
package `libsql` 0.5.29.

## What you can write in a schema

Everything [@uncutsql/sqlite accepts](../sqlite/README.md#what-you-can-write-in-a-schema), with
these differences.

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

## Use as a library

```ts
import { Effect } from "effect";

import { schema } from "@uncutsql/libsql";

const statements = Effect.runSync(schema.decode(`CREATE TABLE t (id INTEGER) RANDOM ROWID;`));
const text = Effect.runSync(schema.encode(statements));
```

The package exports `libsqlGrammar()`, which builds an independent grammar, and its default
instance `grammar`, with the codecs `schema`, `createTable` and `expression`. The AST types are
[@uncutsql/sqlite](../sqlite/README.md)'s; a table's `options` may also hold `"RANDOM ROWID"`.
All operations return [Effect](https://effect.website) values.
