// `connect`: runs and transactions as Promises, on SQLite and PostgreSQL. Failures reject with the
// library's errors, or with what the body rejected with, themselves. Runs on the scenario's
// database (see scenarios.ts), on its own.
import assert from "node:assert/strict";

import { checkMutation, checkQuery } from "../src/define.ts";
import { connect, GraphCheckError, GraphExecutionError } from "../src/index.ts";
import type { GraphExecutor, GraphMutation, GraphQuery, GraphSchema } from "../src/index.ts";

export const promises = async (executor: GraphExecutor, schema: GraphSchema): Promise<void> => {
  const app = connect({ targets: [executor.dialect] }, executor);
  const setLikes: GraphMutation<unknown, { id: number; likes: number }> = {
    checked: checkMutation(schema, {
      set: { likes: { param: "likes" } },
      update: "posts",
      where: { eq: ["id", { param: "id" }] },
    }),
    kind: "mutation",
  };
  const likes: GraphQuery<{ p: { likes: number }[] }, Record<string, never>> = {
    checked: checkQuery(schema, {
      p: { from: "posts", orderBy: [{ asc: "id" }], select: { likes: "likes" } },
    }),
    kind: "query",
  };
  const duplicate: GraphMutation<unknown, Record<string, never>> = {
    checked: checkMutation(schema, {
      create: "users",
      values: { email: { value: "ada@example.com" }, first_name: { value: "Ada" } },
    }),
    kind: "mutation",
  };
  const read = async () => (await app.run(likes)).p.map((row) => row.likes);
  const reset = async () => {
    await app.run(setLikes, { id: 1, likes: 80 });
    await app.run(setLikes, { id: 2, likes: 3 });
  };

  // A run resolves with its result; a refused statement rejects with the library's error.
  assert.deepEqual(await read(), [80, 3]);
  await assert.rejects(app.run(duplicate), GraphExecutionError);
  // The constraint it was refused by, as the database names it.
  const taken = await app.safeRun(duplicate);
  assert.ok(!taken.success && taken.error._tag === "GraphExecutionError");
  assert.deepEqual(
    { ...taken.error.violation, constraint: undefined },
    { columns: ["email"], constraint: undefined, kind: "unique", table: "users" },
  );
  const orphan = await app.safeRun({
    checked: checkMutation(schema, {
      create: "posts",
      values: { content: { value: "x" }, user_id: 999 },
    }),
    kind: "mutation",
  } as GraphMutation<unknown, Record<string, never>>);
  assert.ok(!orphan.success && orphan.error._tag === "GraphExecutionError");
  assert.equal(orphan.error.violation?.kind, "foreignKey");
  if (executor.dialect === "postgresql") {
    assert.deepEqual(orphan.error.violation, {
      columns: ["user_id"],
      constraint: "author",
      kind: "foreignKey",
      table: "posts",
    });
  }

  // Committed when the body resolves, with its value.
  const value = await app.transaction(async (tx) => {
    await tx.run(setLikes, { id: 1, likes: 1 });
    await tx.run(setLikes, { id: 2, likes: 2 });
    return "done";
  });
  assert.equal(value, "done");
  assert.deepEqual(await read(), [1, 2]);
  await reset();

  // Rolled back when it rejects, with its rejection itself.
  const stop = new Error("stop");
  await assert.rejects(
    app.transaction(async (tx) => {
      await tx.run(setLikes, { id: 1, likes: 1 });
      return Promise.reject(stop);
    }),
    (error) => error === stop,
  );
  assert.deepEqual(await read(), [80, 3]);

  // A transaction inside is a savepoint: its rejection undoes only its own writes.
  await app.transaction(async (tx) => {
    await tx.run(setLikes, { id: 1, likes: 1 });
    await assert.rejects(
      tx.transaction(async (inner) => {
        await inner.run(setLikes, { id: 2, likes: 2 });
        return Promise.reject(stop);
      }),
      (error) => error === stop,
    );
    // Inside a savepoint's body, the handle it was opened from is refused: the savepoint holds the
    // connection, so that run would wait for the body, and the body for the run.
    await tx.transaction(async (inner) => {
      await assert.rejects(
        tx.run(likes),
        (error) =>
          error instanceof GraphCheckError &&
          error.message.includes("a savepoint of this transaction is open"),
      );
      await inner.run(likes);
    });
    // A statement the database refuses: the mutation's own savepoint keeps the transaction going.
    await assert.rejects(tx.run(duplicate), GraphExecutionError);
    // safeRun gives it back instead of rejecting.
    const refused = await tx.safeRun(duplicate);
    assert.ok(!refused.success && refused.error instanceof GraphExecutionError);
    await tx.run(setLikes, { id: 2, likes: 4 });
  });
  assert.deepEqual(await read(), [1, 4]);
  await reset();

  // What the body started through `tx` runs before the transaction ends, awaited or not.
  let started: Promise<unknown> = Promise.resolve();
  await app.transaction(async (tx) => {
    started = tx.run(setLikes, { id: 1, likes: 7 });
  });
  await started;
  assert.deepEqual(await read(), [7, 3]);
  await reset();

  // Once it has ended, its handle runs nothing.
  let kept: Parameters<Parameters<typeof app.transaction>[0]>[0] | undefined;
  await app.transaction(async (tx) => {
    kept = tx;
  });
  await assert.rejects(kept!.run(likes), (error) => {
    assert.ok(error instanceof GraphCheckError);
    assert.match(error.message, /this transaction has ended/);
    return true;
  });
  const ended = await kept!.safeRun(likes);
  assert.ok(!ended.success && ended.error._tag === "GraphCheckError");

  // Options: those of the dialect.
  if (executor.dialect === "postgresql") {
    const postgresql = connect(
      { targets: ["postgresql"] },
      executor as GraphExecutor<"postgresql">,
    );
    await assert.rejects(
      postgresql.transaction((tx) => tx.run(setLikes, { id: 1, likes: 1 }), { readOnly: true }),
      /read-only transaction/,
    );
    assert.equal(await postgresql.transaction((tx) => tx.advisoryLock(42n)), true);
    // A query that fails aborts the transaction, safeRun or not: what follows is refused.
    const locking: GraphQuery<unknown, Record<string, never>> = {
      checked: checkQuery(schema, {
        p: { from: "posts", lock: "update", select: { likes: "likes" } },
      }),
      kind: "query",
    };
    const outcomes = await postgresql.transaction(
      async (tx) => [(await tx.safeRun(locking)).success, await tx.safeRun(likes)] as const,
      { readOnly: true },
    );
    assert.equal(outcomes[0], false);
    assert.ok(!outcomes[1].success);
    assert.match(outcomes[1].error.message, /current transaction is aborted/);
    // In a savepoint of its own, its failure is rolled back to, and the transaction goes on.
    const kept = await postgresql.transaction(
      async (tx) => {
        const lost = await tx.transaction((savepoint) => savepoint.run(locking)).catch(() => null);
        return [lost, await tx.run(likes)] as const;
      },
      { readOnly: true },
    );
    assert.deepEqual(kept, [null, { p: [{ likes: 80 }, { likes: 3 }] }]);
  } else {
    const sqlite = connect({ targets: ["sqlite"] }, executor as GraphExecutor<"sqlite">);
    assert.deepEqual(
      await sqlite.transaction(async (tx) => (await tx.run(likes)).p.length, { mode: "immediate" }),
      2,
    );
  }
  assert.deepEqual(await read(), [80, 3]);
};
