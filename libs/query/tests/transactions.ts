// Transactions on SQLite and PostgreSQL: committed, rolled back, nested as savepoints, and taking
// their turn on the connection. Runs on the scenario's database (see scenarios.ts), on its own.
import assert from "node:assert/strict";

import { Cause, Effect, Exit } from "effect";

import { checkMutation, checkQuery } from "../src/define.ts";
import { runMutation, runQuery } from "../src/execute.ts";
import type { GraphExecutor, GraphSchema } from "../src/index.ts";

export const transactions = async (
  executor: GraphExecutor,
  schema: GraphSchema,
  /** A pool: other fibers run on other clients, without waiting. */
  pool = false,
): Promise<void> => {
  const setLikes = checkMutation(schema, {
    set: { likes: { param: "likes" } },
    update: "posts",
    where: { eq: ["id", { param: "id" }] },
  });
  const likes = checkQuery(schema, {
    p: { from: "posts", orderBy: [{ asc: "id" }], select: { likes: "likes" } },
  });
  assert.deepEqual([...setLikes.issues, ...likes.issues], []);
  const set = (id: number, value: number) => runMutation(executor, setLikes, { id, likes: value });
  const read = Effect.map(runQuery(executor, likes, {}), (result) =>
    (result as { readonly p: readonly { readonly likes: number }[] }).p.map((row) => row.likes),
  );
  const reset = set(1, 80).pipe(Effect.andThen(set(2, 3)));
  const runExit = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.exit(effect));

  // Committed when the body succeeds.
  await Effect.runPromise(executor.transaction(Effect.andThen(set(1, 1), set(2, 2))));
  assert.deepEqual(await Effect.runPromise(read), [1, 2]);
  await Effect.runPromise(reset);

  // Rolled back when it fails, with the body's failure.
  const failed = await runExit(
    executor.transaction(Effect.andThen(set(1, 1), Effect.fail("stop" as const))),
  );
  assert.ok(Exit.isFailure(failed));
  assert.deepEqual(await Effect.runPromise(read), [80, 3]);

  // Rolled back when an update with onMissing: "fail" finds no row: the writes before it too.
  const setOrFail = checkMutation(schema, {
    onMissing: "fail",
    set: { likes: { param: "likes" } },
    update: "posts",
    where: { eq: ["id", { param: "id" }] },
  });
  assert.deepEqual(setOrFail.issues, []);
  const missing = await runExit(
    executor.transaction(
      Effect.andThen(set(1, 1), runMutation(executor, setOrFail, { id: 999, likes: 2 })),
    ),
  );
  assert.ok(Exit.isFailure(missing));
  assert.equal((Cause.squash(missing.cause) as { _tag: string })._tag, "GraphMissingError");
  assert.deepEqual(await Effect.runPromise(read), [80, 3]);

  // Rolled back when it is interrupted.
  assert.ok(
    Exit.isFailure(
      await runExit(executor.transaction(Effect.andThen(set(1, 1), Effect.interrupt))),
    ),
  );
  assert.deepEqual(await Effect.runPromise(read), [80, 3]);

  // A transaction inside another is a savepoint: its failure undoes only its own writes.
  await Effect.runPromise(
    executor.transaction(
      Effect.gen(function* () {
        yield* set(1, 1);
        yield* Effect.exit(executor.transaction(Effect.andThen(set(2, 2), Effect.fail("inner"))));
        // A statement the database refuses: PostgreSQL would abort the whole transaction, the
        // mutation's own savepoint keeps it going.
        yield* Effect.exit(
          runMutation(
            executor,
            checkMutation(schema, {
              create: "users",
              values: { email: { value: "ada@example.com" }, first_name: { value: "Ada" } },
            }),
            {},
          ),
        );
        yield* set(2, 4);
      }),
    ),
  );
  assert.deepEqual(await Effect.runPromise(read), [1, 4]);
  await Effect.runPromise(reset);

  // Other fibers wait for the transaction: they never read or write inside it.
  const [, seen] = await Effect.runPromise(
    Effect.all(
      [
        Effect.exit(
          executor.transaction(
            Effect.andThen(
              set(1, 1),
              Effect.andThen(Effect.sleep("20 millis"), Effect.fail("late")),
            ),
          ),
        ),
        Effect.andThen(Effect.sleep("5 millis"), read),
      ],
      { concurrency: "unbounded" },
    ),
  );
  assert.deepEqual(seen, [80, 3]);

  // Options: those of the dialect open the transaction; a savepoint takes none.
  const options =
    executor.dialect === "postgresql"
      ? { isolation: "serializable", readOnly: true }
      : { isolation: "serializable", mode: "immediate" };
  const message = (exit: Exit.Exit<unknown, unknown>) =>
    Exit.isFailure(exit) ? String((Cause.squash(exit.cause) as Error).message) : "succeeded";
  assert.deepEqual(await Effect.runPromise(executor.transaction(read, options as never)), [80, 3]);
  if (executor.dialect === "postgresql") {
    assert.match(
      message(await runExit(executor.transaction(set(1, 1), options as never))),
      /read-only transaction/,
    );
  }
  assert.equal(
    message(await runExit(executor.transaction(executor.transaction(read, options as never)))),
    "a transaction inside another is a savepoint: it takes no options",
  );
  assert.equal(
    message(await runExit(executor.transaction(read, { level: 1 } as never))),
    `'level' is not an option of ${executor.dialect} transactions`,
  );
  assert.deepEqual(await Effect.runPromise(read), [80, 3]);

  // On one connection, a fiber outside waits for the transaction; on a pool, it runs beside it.
  const order: string[] = [];
  await Effect.runPromise(
    Effect.all(
      [
        executor.transaction(
          Effect.andThen(
            Effect.sleep("30 millis"),
            Effect.sync(() => order.push("transaction")),
          ),
        ),
        Effect.andThen(
          Effect.sleep("5 millis"),
          Effect.map(read, () => order.push("outside")),
        ),
      ],
      { concurrency: "unbounded" },
    ),
  );
  assert.deepEqual(order, pool ? ["outside", "transaction"] : ["transaction", "outside"]);

  // Fibers forked by the body take part in it.
  await Effect.runPromise(
    executor.transaction(Effect.all([set(1, 5), set(2, 6)], { concurrency: "unbounded" })),
  );
  assert.deepEqual(await Effect.runPromise(read), [5, 6]);
  await Effect.runPromise(reset);
};
