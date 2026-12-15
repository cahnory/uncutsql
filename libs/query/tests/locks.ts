// Locks on SQLite and PostgreSQL, with two connections: `a` holds, `b` meets the lock. Runs on the
// scenario's database (see scenarios.ts). SQLite has no row locks: a lock takes its write lock.
import assert from "node:assert/strict";

import { Cause, Deferred, Effect, Exit } from "effect";

import { checkMutation, checkQuery } from "../src/define.ts";
import { runMutation, runQuery } from "../src/execute.ts";
import { advisoryLock } from "../src/index.ts";
import type { GraphExecutionError, GraphExecutor, GraphSchema } from "../src/index.ts";

const failure = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) ? String((Cause.squash(exit.cause) as Error).message) : "succeeded";
/** The contention a failed run reports: another transaction was in the way. */
const contention = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) ? (Cause.squash(exit.cause) as GraphExecutionError).contention : undefined;

export const locks = async (
  a: GraphExecutor,
  b: GraphExecutor,
  schema: GraphSchema,
): Promise<void> => {
  const query = (definition: unknown) => {
    const checked = checkQuery(schema, definition);
    assert.deepEqual(checked.issues, []);
    return (executor: GraphExecutor) => runQuery(executor, checked, {});
  };
  const lockFirst = (onLocked: string) =>
    query({
      p: {
        from: "posts",
        lock: "update",
        onLocked,
        select: { id: "id" },
        where: { eq: ["id", 1] },
      },
    });
  const allPosts = (onLocked: string) =>
    query({ p: { from: "posts", lock: "update", onLocked, select: { id: "id" } } });

  // Outside a transaction, a lock would end with its statement.
  assert.match(
    failure(await Effect.runPromise(Effect.exit(lockFirst("wait")(a)))),
    /a query that locks rows runs in a transaction/,
  );

  // Every node selected as a field can lock: the root rows, a nested node, a one node, the nodes of
  // a query of several fields, and those a mutation reads back.
  const forms = query({
    n: { count: "posts" },
    u: {
      from: "users",
      lock: "keyShare",
      orderBy: [{ asc: "id" }],
      select: {
        id: "id",
        posts: { from: "posts", lock: "noKeyUpdate", onLocked: "skip", select: { id: "id" } },
      },
    },
  });
  const one = query({
    p: {
      from: "posts",
      lock: "share",
      onLocked: "fail",
      select: { author: { from: "author", lock: "update", select: { id: "id" } }, id: "id" },
    },
  });
  const like = checkMutation(schema, {
    select: { author: { from: "author", lock: "share", select: { id: "id" } }, likes: "likes" },
    set: { likes: { add: ["likes", 1] } },
    update: "posts",
    where: { eq: ["id", 1] },
  });
  assert.deepEqual(like.issues, []);
  const read = await Effect.runPromise(
    a.transaction(Effect.all([forms(a), one(a), allPosts("wait")(a), runMutation(a, like, {})])),
  );
  assert.deepEqual(read, [
    {
      n: 2,
      u: [
        { id: 1, posts: [{ id: 1 }] },
        { id: 2, posts: [{ id: 2 }] },
      ],
    },
    {
      p: [
        { author: { id: 1 }, id: 1 },
        { author: { id: 2 }, id: 2 },
      ],
    },
    { p: [{ id: 1 }, { id: 2 }] },
    { author: { id: 1 }, likes: 81 },
  ]);

  // While `a` holds a lock, `b` meets it: `fail` gives up at once.
  const meet = <A, E>(other: Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      const held = yield* Deferred.make<void>();
      const done = yield* Deferred.make<void>();
      const holder = a.transaction(
        Effect.andThen(
          lockFirst("wait")(a),
          Effect.andThen(Deferred.succeed(held, undefined), Deferred.await(done)),
        ),
      );
      const [, met] = yield* Effect.all(
        [
          holder,
          Deferred.await(held).pipe(
            Effect.andThen(Effect.exit(b.transaction(other))),
            Effect.tap(() => Deferred.succeed(done, undefined)),
          ),
        ],
        { concurrency: "unbounded" },
      );
      return met;
    });
  const started = Date.now();
  const failed = await Effect.runPromise(meet(lockFirst("fail")(b)));
  assert.match(
    failure(failed),
    a.dialect === "sqlite" ? /database is locked/ : /could not obtain lock/,
  );
  assert.deepEqual(contention(failed), { kind: "locked" });
  // SQLite would wait for the connection's busy timeout otherwise.
  assert.ok(Date.now() - started < 1000);

  if (a.dialect === "postgresql") {
    // `skip` leaves out the rows another transaction holds.
    const skipped = await Effect.runPromise(meet(allPosts("skip")(b)));
    assert.ok(Exit.isSuccess(skipped));
    assert.deepEqual(skipped.value, { p: [{ id: 2 }] });

    // An advisory lock: an application key, held until the transaction ends.
    const key = 42n;
    assert.match(
      failure(
        await Effect.runPromise(Effect.exit(advisoryLock(a as GraphExecutor<"postgresql">, key))),
      ),
      /an advisory lock is held until its transaction ends/,
    );
    const pg = (executor: GraphExecutor) => executor as GraphExecutor<"postgresql">;
    const [skippedKey, failedKey, sharedKey] = await Effect.runPromise(
      Effect.gen(function* () {
        const held = yield* Deferred.make<void>();
        const done = yield* Deferred.make<void>();
        const holder = a.transaction(
          Effect.andThen(
            advisoryLock(pg(a), key),
            Effect.andThen(Deferred.succeed(held, undefined), Deferred.await(done)),
          ),
        );
        const [, results] = yield* Effect.all(
          [
            holder,
            Deferred.await(held).pipe(
              Effect.andThen(
                Effect.all([
                  b.transaction(advisoryLock(pg(b), key, { onLocked: "skip" })),
                  Effect.exit(b.transaction(advisoryLock(pg(b), key, { onLocked: "fail" }))),
                  b.transaction(advisoryLock(pg(b), [1, 2], { onLocked: "skip", shared: true })),
                ]),
              ),
              Effect.tap(() => Deferred.succeed(done, undefined)),
            ),
          ],
          { concurrency: "unbounded" },
        );
        return results;
      }),
    );
    assert.equal(skippedKey, false);
    assert.equal(failure(failedKey), "the advisory lock is held by another transaction");
    assert.deepEqual(contention(failedKey), { kind: "locked" });
    assert.equal(sharedKey, true);
    assert.equal(
      await Effect.runPromise(b.transaction(advisoryLock(pg(b), key, { onLocked: "skip" }))),
      true,
    );

    // Two serializable transactions each read what the other writes: one of them fails, to be run
    // again.
    const total = query({ total: { sum: "posts/likes" } });
    const bump = checkMutation(schema, {
      set: { likes: { add: ["likes", 1] } },
      update: "posts",
      where: { eq: ["id", { param: "id" }] },
    });
    assert.deepEqual(bump.issues, []);
    const skew = await Effect.runPromise(
      Effect.gen(function* () {
        const read = [yield* Deferred.make<void>(), yield* Deferred.make<void>()] as const;
        const side = (executor: GraphExecutor, index: 0 | 1) =>
          Effect.exit(
            pg(executor).transaction(
              Effect.gen(function* () {
                yield* total(executor);
                yield* Deferred.succeed(read[index], undefined);
                yield* Deferred.await(read[index === 0 ? 1 : 0]);
                yield* runMutation(executor, bump, { id: index + 1 });
              }),
              { isolation: "serializable" },
            ),
          );
        return yield* Effect.all([side(a, 0), side(b, 1)], { concurrency: "unbounded" });
      }),
    );
    const failed = skew.filter((exit) => Exit.isFailure(exit));
    assert.equal(failed.length, 1);
    assert.deepEqual(contention(failed[0]!), { kind: "serialization" });

    // Two transactions take the first row a limit keeps at once: the second finds it changed by
    // the first, and writes nothing rather than write it again.
    const take = checkMutation(schema, {
      limit: 1,
      orderBy: [{ asc: "id" }],
      set: { likes: 100_000 },
      update: "posts",
      where: { lt: ["likes", 100_000] },
    });
    assert.deepEqual(take.issues, []);
    const taken = await Effect.runPromise(
      Effect.gen(function* () {
        const held = yield* Deferred.make<void>();
        const done = yield* Deferred.make<void>();
        const first = a.transaction(
          Effect.gen(function* () {
            const count = yield* runMutation(a, take, {});
            yield* Deferred.succeed(held, undefined);
            yield* Deferred.await(done);
            return count;
          }),
        );
        const second = Effect.andThen(
          Deferred.await(held),
          b.transaction(runMutation(b, take, {})),
        );
        // The second waits for the row the first holds, then the first commits.
        const release = Effect.andThen(
          Deferred.await(held),
          Effect.andThen(Effect.sleep("200 millis"), Deferred.succeed(done, undefined)),
        );
        const [one, other] = yield* Effect.all([first, second, release], {
          concurrency: "unbounded",
        });
        return [one, other];
      }),
    );
    assert.deepEqual(taken, [1, 0]);
  }
};
