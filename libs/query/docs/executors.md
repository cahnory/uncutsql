# Executors and dialects

An executor is one connection: `sqliteExecutor` with a `node:sqlite` database, `postgresqlExecutor`
with a `pg` client. What runs outside its transaction waits for it to end, so it never reads its
writes before the commit. `postgresqlPoolExecutor(pool)` takes a `pg` pool instead: each
transaction holds a client of its own until it ends, and what runs outside it runs beside it on
other clients. `graphExecutor(dialect, statement)` adapts any other driver as one connection: the
statement gives `{ rows, changes }`: its rows, and, when its options say `changes: true`, the
number of rows it inserted, updated or deleted (only that number is used then). It must return integers
exactly (a bigint, or a string, beyond 2^53), as `sqliteExecutor` and `pg` do.

A definition is compiled the first time it runs on an executor of a dialect, not for each of its
targets ahead of time, and its statement is prepared once per connection:
`sqliteExecutor` keeps its prepared statements, and `pg` prepares a definition's statement under a
name the first time a client runs it.

The schema records the dialect it is replayed from, and its definitions run only on an executor of
that dialect: running a SQLite schema on PostgreSQL is refused by the types, and by `run`.
`database(schema, { targets: ["sqlite", "postgresql"] })` names more dialects, to change dialect
over time or by environment:

- the definitions then run on each of them, and every part of the grammar compiles for every
  dialect, the same way;
- text sorts and compares by its bytes on every one (a PostgreSQL index of the column's collation
  no longer serves those sorts);
- the targets cover the definitions, not the schema: it stays the one replayed from its dialect's
  SQL, and a column can differ between dialects (an SQLite `INTEGER` is 64-bit).

## `GraphExecutor<D>`

One connection of the dialect `D`, as the graph uses it.

| Member                        | Type                                          | Meaning                                                                                       |
| ----------------------------- | --------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `dialect`                     | `D`                                           | `"sqlite"` or `"postgresql"`.                                                                 |
| `all(sql, params, options?)`  | `Effect<readonly Row[], GraphExecutionError>` | Runs a statement and gives its rows.                                                          |
| `run(sql, params, options?)`  | `Effect<number, GraphExecutionError>`         | Runs a statement and gives the number of rows it inserted, updated or deleted.                |
| `transaction(body, options?)` | `Effect<A, E \| GraphExecutionError, R>`      | Runs the Effect `body` in a transaction; inside another, a savepoint, which takes no options. |
| `inTransaction`               | `Effect<boolean>`                             | Whether the current fiber is inside a transaction of this executor.                           |

An application rarely calls these: `connect`, `connectEffect` and `run` do. A `Row` is
`Readonly<Record<string, unknown>>`.

## Executors

| Function                            | Takes                                                                                                                                         |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `sqliteExecutor(connection)`        | `SqliteConnection`: a `node:sqlite` `DatabaseSync`, or anything with its `prepare` (whose statements have `all`, `run` and `setReadBigInts`). |
| `postgresqlExecutor(connection)`    | `PostgresqlConnection`: a `pg` `Client`, or anything with `query({ name?, text, values })` giving `{ rows, rowCount }`.                       |
| `postgresqlPoolExecutor(pool)`      | `PostgresqlPool`: a `pg` `Pool`, or anything with that `query` and a `connect()` that lends a client with `release()`.                        |
| `graphExecutor(dialect, statement)` | A `GraphStatement`, to adapt any other driver as one connection.                                                                              |

A `GraphStatement` is `(sql, params, options?) => Effect<Ran, GraphExecutionError>`. `Ran` is
`{ rows, changes }`: the rows, and, when `options.changes` is `true`, the number of rows the
statement inserted, updated or deleted. `StatementOptions` is `{ name?, changes? }`: `name` is the
same for the same statement every time, for a driver that prepares statements by name.
