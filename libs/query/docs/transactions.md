# Transactions

A mutation runs in one transaction. Several definitions share one with `transaction`:

```ts
await app.transaction(async (tx) => {
  await tx.run(unlike, { postId: from });
  await tx.run(like, { postId: to });
});
```

- It commits when the body resolves and rolls back when it rejects, with its rejection.
- What runs through `tx` takes part in it; what runs through `app` does not, and on one connection
  it waits for the transaction to end, so inside the body, run through `tx`.
- The transaction ends once the body and what it started through `tx` have settled; a `tx` kept
  after that runs nothing.
- `tx.safeRun` gives the error back without rejecting.

`tx.transaction(body)` is a savepoint: its rejection undoes only its own writes, and a mutation
inside a transaction is one too. Inside a savepoint's body, run through the savepoint's handle: the
handle it was opened from is refused until it ends, as the savepoint holds the connection.

On PostgreSQL, a query that fails still aborts the transaction, and what follows is refused until
it rolls back. A mutation that fails does not abort it: its savepoint undoes it alone. To go on
after a query that may fail, give it a savepoint of its own, and let it reject:

```ts
await app.transaction(async (tx) => {
  const found = await tx
    .transaction((savepoint) => savepoint.run(lookup, { id }))
    .catch(() => null);
  await tx.run(insert, { id }); // runs, even when lookup failed
});
```

A query gets no savepoint on its own: it would cost two round trips per query. The savepoint's body
rejects so that it is rolled back to; one that resolves after a failed query releases the
savepoint, which PostgreSQL refuses.

With Effect, the body is an Effect and the transaction follows its fiber, without a handle:

```ts
const app = connectEffect(db, executor);
const move = app.transaction(
  Effect.gen(function* () {
    yield* app.run(unlike, { postId: from });
    yield* app.run(like, { postId: to });
  }),
);
```

It commits when the body succeeds and rolls back when it fails or is interrupted.
`executor.transaction(body)` does the same without `connectEffect`. What runs on the executor from
the body's fibers takes part in it, and a transaction inside another is a savepoint.

The options are those of the executor's dialect. On a portable database, only those every target
has are offered:

| Executor        | Options                                                                                                                          |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL      | `isolation`: `"read committed"`, `"repeatable read"`, `"serializable"`; `readOnly`                                               |
| SQLite          | `mode`: `"deferred"`, `"immediate"`, `"exclusive"` (it says when the lock is taken; SQLite transactions are always serializable) |
| several targets | `isolation: "serializable"`                                                                                                      |

`app.transaction(body, { isolation: "serializable" })` opens a serializable transaction.
PostgreSQL may then refuse the commit (`40001`): the application retries. Only the outermost
transaction takes options; inside another, a transaction is a savepoint, and options there are
refused.

## `Transaction`

The handle a transaction's body gets (`connect`'s `transaction`).

| Member                         | Type                          | Meaning                                                                                           |
| ------------------------------ | ----------------------------- | ------------------------------------------------------------------------------------------------- |
| `run(definition, params?)`     | `Promise<Result>`             | Runs in the transaction; a mutation is a savepoint of it.                                         |
| `safeRun(definition, params?)` | `Promise<SafeResult<Result>>` | The same, resolving with the error instead of rejecting.                                          |
| `transaction(body)`            | `Promise<A>`                  | A savepoint: rolled back alone when its body rejects, the transaction going on. Takes no options. |
| `advisoryLock(key, options?)`  | `Promise<boolean>`            | PostgreSQL only: takes an advisory lock until the transaction ends (see [locks](locks.md)).       |

## `TransactionOptions`

| Executor        | Type                    | Fields                                                                                      |
| --------------- | ----------------------- | ------------------------------------------------------------------------------------------- |
| PostgreSQL      | `PostgresqlTransaction` | `isolation?: "read committed" \| "repeatable read" \| "serializable"`, `readOnly?: boolean` |
| SQLite          | `SqliteTransaction`     | `isolation?: "serializable"`, `mode?: "deferred" \| "immediate" \| "exclusive"`             |
| several targets | —                       | `isolation?: "serializable"`                                                                |
