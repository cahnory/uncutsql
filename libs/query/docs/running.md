# Running definitions

A definition is a value, bound to no connection: check it and compile it without a database.
`connect(db, executor)` binds a database to an executor. `await app.run(definition, params)`
resolves with the result, and a failure rejects with the library's error: `GraphCheckError`,
`GraphParamError`, `GraphExecutionError`, `GraphDecodeError`, `GraphMissingError`. `app.safeRun(definition, params)`
resolves with either instead, like Zod's `safeParse`, with the error typed:

```ts
const result = await app.safeRun(feed, { minLikes: 10, skip: 0 });
if (result.success) {
  result.data; // the result of the query
} else {
  result.error._tag; // "GraphCheckError" | "GraphParamError" | "GraphExecutionError" | "GraphDecodeError" | "GraphMissingError"
}
```

An unexpected failure, a defect of the driver or of the library, still rejects.

The library is written with [Effect](https://effect.website). `connectEffect(db, executor)` gives
the same handle with Effects instead of Promises, to compose in an Effect program, and
`run(executor, definition, params)` runs a definition on any executor as an Effect. The two names
differ on purpose: awaiting an Effect gives the Effect back, without running anything.

See [errors](errors.md) for what each error holds.

## `database(schema, options?)`

Gives a `Database`: the handle definitions are written with. `schema` is the module the generator
writes ([the schema](schema.md)).

| Option    | Type                                    | Meaning                                                                                                |
| --------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `targets` | `readonly ("sqlite" \| "postgresql")[]` | The dialects the definitions may run on, the schema's among them. Default: the schema's dialect alone. |

### `Database`

| Member                        | Type                                              | Meaning                                                                                                       |
| ----------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `query(definition)`           | `GraphQuery<Result, Params>`                      | A query, checked by the types where it is written and at runtime. Its result and params types travel with it. |
| `mutation(definition)`        | `GraphMutation<Result, Params>`                   | A mutation (`create`, `update` or `delete`), checked the same way.                                            |
| `dynamicQuery(definition)`    | `GraphQuery<unknown, Record<string, unknown>>`    | A query built at runtime: checked at runtime only, its result and params unknown to the types.                |
| `dynamicMutation(definition)` | `GraphMutation<unknown, Record<string, unknown>>` | A mutation built at runtime, the same way.                                                                    |
| `schema`                      | `GraphSchema`                                     | The schema it was made with.                                                                                  |
| `targets`                     | `readonly SqlDialect[]`                           | The dialects its definitions may run on.                                                                      |

A definition is a value: write it once, in a module, and run it with params. Its issues, when it
does not check, are found when it runs (`GraphCheckError`), and by the types where it is written.

### `GraphQuery<Result, Params>`, `GraphMutation<Result, Params>`

A checked definition. `ResultOf<typeof definition>` and `ParamsOf<typeof definition>` give its
result and params types:

```ts
const feed = db.query({ posts: { from: "posts", select: { id: "id" }, limit: { param: "n" } } });
type Feed = ResultOf<typeof feed>; // { posts: { id: number }[] }
type FeedParams = ParamsOf<typeof feed>; // { n: number }
```

## `connect(db, executor)`

Binds a database to an executor of a dialect it targets, and gives Promises. The result,
`Connected`, keeps the database's members and adds:

| Member                         | Type                          | Meaning                                                                                    |
| ------------------------------ | ----------------------------- | ------------------------------------------------------------------------------------------ |
| `run(definition, params?)`     | `Promise<Result>`             | Runs a query, or a mutation in one transaction. Rejects with the library's error.          |
| `safeRun(definition, params?)` | `Promise<SafeResult<Result>>` | Runs the same, and resolves with `{ success: true, data }` or `{ success: false, error }`. |
| `transaction(body, options?)`  | `Promise<A>`                  | Runs `body(tx)` in a transaction (see [transactions](transactions.md)).                    |
| `executor`                     | `GraphExecutor`               | The executor it runs on.                                                                   |

`params` may be left out when the definition takes none. `safeRun` still rejects on an unexpected
failure, a defect of the driver or of the library.

## `connectEffect(db, executor)`

The same handle, with Effects: `ConnectedEffect`.

| Member                        | Type                                     | Meaning                                                                        |
| ----------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------ |
| `run(definition, params?)`    | `Effect<Result, RunError>`               | Runs a query, or a mutation in one transaction.                                |
| `transaction(body, options?)` | `Effect<A, E \| GraphExecutionError, R>` | Runs the Effect `body` in a transaction: what its fibers run takes part in it. |
| `executor`                    | `GraphExecutor`                          | The executor it runs on.                                                       |

`RunError` is `GraphCheckError | GraphParamError | GraphExecutionError | GraphDecodeError |
GraphMissingError`.

## `run(executor, definition, params?)`

Runs a definition on any executor of a dialect it targets, as an Effect: what `connectEffect`'s
`run` does, without binding a database.
