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

## Messages of derived sources and creates from rows

A `GraphIssue`'s message for the sources of a node and for a create with `from`; the types show the
same ones at the same locations. `<…>` stands for a name or a path of the definition.

| Message                                                                                                                                | When                                                                                |
| -------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `✗ a source needs a select: its fields are the columns read from it`                                                                   | A node used as a source has no `select`.                                            |
| `✗ '<path>' gives a set: a field of a source is a value (take the relation as the source)`                                             | A field of a source is a path through a `many` relation, or a node.                 |
| `✗ '<path>': '<head>' reads a source, it can only start a path in v1`                                                                  | A path goes through a source (`$posts/$recent`), or an alias that reaches one.      |
| `✗ '<path>': unknown segment '<name>': the source does not copy '<a>' (valid: '<b>', ...)`                                             | A relation the source does not keep: it does not copy the columns it needs.         |
| `✗ the source has no key: offset needs one to page in a stable order`                                                                  | `offset` over a source that keeps no key.                                           |
| `✗ offset needs an orderBy that covers a key of the source ("<field>"): rows with equal sort keys would move between pages`            | `offset` over a keyed source, without an `orderBy` that covers its key.             |
| `✗ after needs an orderBy that covers a key of the source ("<field>"): a row that ties with the cursor would be skipped or read twice` | `after` over a keyed source, without an `orderBy` that covers its key.              |
| `✗ lock takes the rows of a table, not of a source`                                                                                    | `lock` on a node, or under one, whose rows are a source's.                          |
| `✗ onMissing takes a node selected at the query's root, not a source`                                                                  | `onMissing` on a source.                                                            |
| `✗ onMissing takes a node selected at the query's root, not the source of a create`                                                    | `onMissing` on the `from` of a create.                                              |
| `✗ a create with from locks no row: lock the rows in a query first`                                                                    | `lock` on the `from` of a create.                                                   |
| `✗ a create with from writes one row per row of its source: values is one object`                                                      | `values` of a create with `from` is a list.                                         |
| `✗ a create with from writes no nested rows: each would need the key of each created row (write them in another mutation)`             | A value of a create with `from` is a row or a list: nested writes.                  |
| `✗ a create with from takes one row to write under: an update whose where fixes a key, or a create of one row`                         | A create with `from` under a relation whose parent is not one row.                  |
| `✗ '<column>' is filled from the parent row`                                                                                           | `values` of a create with `from` under a relation writes a foreign key it fills.    |
| `✗ create takes from and values, not '<key>'`                                                                                          | A create with `from` has a key of its own, such as `limit`.                         |
| `✗ '<column>' is NOT NULL without default`                                                                                             | `values` of a create with `from` leaves a `NOT NULL` column unwritten.              |
| `✗ '<column>': got a single number \| null, '<column>' is NOT NULL: use { coalesce: [...] } or { required: [...] }`                    | A source field that may be NULL goes into a `NOT NULL` column.                      |
| `✗ cannot write a string into '<column>' (number)`                                                                                     | A field of a source does not fit the written column's type.                         |
| `✗ '<path>': '<table>' has no key: the select of a create or an update reads the columns of the written row only`                      | The `select` of a create from rows reads through a relation of a table with no key. |
| `✗ '<path>': values reads other rows through the 'one' relations of the row only`                                                      | `values` under a create with `from` reads a relation that is not a `one` one.       |
| `✗ onConflict of a create with from is set: "nothing": a row of the source may meet the same key twice`                                | `onConflict.set` of a create with `from` has columns.                               |
| `✗ onConflict.where decides whether the existing row is updated: it needs a set, not "nothing"`                                        | `onConflict.where` beside `set: "nothing"`.                                         |
| `✗ onConflict needs a source with a key: which of its duplicate rows is written would depend on the database`                          | `onConflict` of a create whose source keeps no key.                                 |
