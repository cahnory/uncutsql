// Transactions on SQLite and PostgreSQL: committed, rolled back, nested as savepoints, and taking
// their turn on the connection. Runs on the scenario's database (see scenarios.ts), on its own.
import assert from "node:assert/strict";

import { Effect, Exit } from "effect";

import { checkMutation, checkQuery, runMutation, runQuery } from "../src/index.ts";
import type { GraphExecutor, GraphSchema } from "../src/index.ts";

export const transactions = async (executor: GraphExecutor, schema: GraphSchema): Promise<void> => {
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

  // Fibers forked by the body take part in it.
  await Effect.runPromise(
    executor.transaction(Effect.all([set(1, 5), set(2, 6)], { concurrency: "unbounded" })),
  );
  assert.deepEqual(await Effect.runPromise(read), [5, 6]);
  await Effect.runPromise(reset);
};
