# Locks

A node locks the rows it reads until the transaction ends:

```ts
const nextJob = db.query({
  job: {
    from: "jobs",
    limit: 1,
    lock: "update", // or "noKeyUpdate", "share", "keyShare"
    onLocked: "skip", // or "wait" (default), "fail"
    orderBy: [{ asc: "id" }],
    select: { id: "id", payload: "payload" },
    where: { isNull: ["done_at"] },
  },
});
```

PostgreSQL locks the node's rows (`FOR UPDATE OF ... SKIP LOCKED`). SQLite has no row locks, so it
takes the database's write lock, which covers every row. A query that locks runs in a transaction.
On PostgreSQL, `tx.advisoryLock(key, { onLocked, shared })` locks a key of the application's until
the transaction ends (`advisoryLock(executor, key, options)` with Effect).

## `advisoryLock(executor, key, options?)`

Takes a PostgreSQL advisory lock until the transaction ends (`pg_advisory_xact_lock`), as an
Effect of `boolean`: `true` when taken, `false` when skipped. It locks a key of the application's,
not rows, and is refused outside a transaction (`GraphCheckError`). `tx.advisoryLock(key,
options?)` does the same from a Promise transaction.

| Parameter          | Type                                   | Meaning                                                                   |
| ------------------ | -------------------------------------- | ------------------------------------------------------------------------- |
| `key`              | `bigint \| number \| [number, number]` | One 64-bit integer, or two 32-bit ones (`AdvisoryKey`).                   |
| `options.onLocked` | `"wait" \| "skip" \| "fail"`           | When another transaction holds it: wait (default), give `false`, or fail. |
| `options.shared`   | `boolean`                              | Shared: held with other shared holders, never with an exclusive one.      |
