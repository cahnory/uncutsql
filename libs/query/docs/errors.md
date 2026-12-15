# Errors

`run` rejects, `safeRun` resolves with, and `connectEffect`'s `run` fails with one of five errors.
Each is an Effect tagged error: `_tag` tells them apart, and `message` describes the failure.

| Error                 | When                                                                                     | Fields                                                     |
| --------------------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `GraphCheckError`     | The definition does not check: nothing reaches the database.                             | `issues: readonly GraphIssue[]`                            |
| `GraphParamError`     | A param is missing, unknown, or does not fit its position.                               | `issues: readonly GraphIssue[]`                            |
| `GraphExecutionError` | The database refused a statement.                                                        | `sql`, `cause`, `violation?`, `contention?`                |
| `GraphDecodeError`    | A value its result type cannot hold exactly (an integer beyond 2^53): never rounded.     | `path`: where the value is in the result (`field.0.field`) |
| `GraphMissingError`   | A node of the query's root, an update or a delete with `onMissing: "fail"` found no row. | `table`, `path`                                            |

Deriving the schema is the generator's: its `GraphSchemaError` belongs to
[@uncutsql/generator-query](../../generator-query/README.md), never to a run.

A `GraphIssue` is `{ location, message }`: `location` is the path to the wrong part of the
definition (`["posts", "where", "eq", 0]`), and `message` the one the types show there, starting
with `✗`.

A `GraphMissingError` (`onMissing: "fail"`) names the `table` no row was found in and, for a query,
the `path` of the node. It does not hold the values searched for: they would end up in the logs.

A statement the database refuses by a constraint gives a `GraphExecutionError` whose `violation`
says which, as far as the database tells it: `{ kind: "unique", table: "users", columns: ["email"] }`.
`kind` is `"unique"`, `"foreignKey"`, `"notNull"` or `"check"`; PostgreSQL adds the constraint's
name, SQLite names no table or column for a foreign key. `violationOf(error)` reads the same from
the error of another driver.

A statement that failed because another transaction was in the way gives a `GraphExecutionError`
whose `contention` says how: `{ kind: "deadlock" }`, `{ kind: "serialization" }` (a serializable
transaction, or a SQLite WAL snapshot, read what another changed since) or `{ kind: "locked" }` (a
lock not available in time: `onLocked: "fail"`, a lock or busy timeout). Nothing is wrong with the
data: the transaction may be run again as it is. `contentionOf(error)` reads the same from the
error of another driver.

## `ConstraintViolation`

| Field        | Type                                               | Meaning                                             |
| ------------ | -------------------------------------------------- | --------------------------------------------------- |
| `kind`       | `"unique" \| "foreignKey" \| "notNull" \| "check"` | The constraint. A primary key is a unique one.      |
| `table`      | `string?`                                          | Its table, by its SQL name, when the database says. |
| `columns`    | `readonly string[]?`                               | Its columns, when the database says.                |
| `constraint` | `string?`                                          | Its name: PostgreSQL's, or a SQLite `CHECK`'s.      |

## `Contention`

`{ kind: "deadlock" | "serialization" | "locked" }`. The transaction may be run again as it is; how
often and how long to wait is the application's policy:

```ts
const result = await app.safeRun(transfer, { from, to, amount });
if (!result.success && result.error._tag === "GraphExecutionError") {
  if (result.error.contention !== undefined) {
    // retry, by the application's policy
  }
}
```

## `violationOf(error)`, `contentionOf(error)`

Read a `ConstraintViolation` or a `Contention` from the error of a driver (`pg`, `node:sqlite`, and
drivers that give the `SQLITE_*` code), or give `undefined`. The executors of the library fill
`violation` and `contention` with them; an application that runs its own SQL beside can use them
too.
