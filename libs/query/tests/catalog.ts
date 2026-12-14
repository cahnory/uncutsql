// A second schema, for what the first one does not hold: a table without a key, and more to come.
// The scenario runs on SQLite and on PostgreSQL (catalog.test.ts).
import assert from "node:assert/strict";

import { Effect, Result } from "effect";

import { checkMutation, checkQuery, runMutation, runQuery } from "../src/index.ts";
import type { GraphExecutor, GraphSchema } from "../src/index.ts";

export const catalogSql = {
  postgresql: `
CREATE TABLE events (
  name TEXT NOT NULL,
  amount INTEGER NOT NULL
);
`,
  sqlite: `
CREATE TABLE events (
  name TEXT NOT NULL,
  amount INTEGER NOT NULL
) STRICT;
`,
};

const read = (executor: GraphExecutor, schema: GraphSchema, definition: unknown, params = {}) => {
  const checked = checkQuery(schema, definition);
  assert.deepEqual(checked.issues, []);
  return Effect.runPromise(runQuery(executor, checked, params));
};

const write = async (
  executor: GraphExecutor,
  schema: GraphSchema,
  definition: unknown,
  params = {},
) => {
  const checked = checkMutation(schema, definition);
  assert.deepEqual(checked.issues, []);
  const result = await Effect.runPromise(Effect.result(runMutation(executor, checked, params)));
  assert.ok(Result.isSuccess(result), JSON.stringify(result));
  return result.success;
};

/** Counts the statements an executor runs, to see what a write costs. */
export const counting = (executor: GraphExecutor) => {
  const statements: string[] = [];
  const counted: GraphExecutor = {
    ...executor,
    all: (sql, params) => {
      statements.push(sql);
      return executor.all(sql, params);
    },
  };
  return { counted, statements };
};

export const catalogScenario = async (executor: GraphExecutor, schema: GraphSchema) => {
  const { counted, statements } = counting(executor);

  // A table without a key: its written rows cannot be read back, the select reads them as written.
  assert.deepEqual(
    await write(counted, schema, {
      create: "events",
      select: { label: { concat: ["name", { value: "!" }] }, twice: { mul: ["amount", 2] } },
      values: [
        { amount: 1, name: { value: "a" } },
        { amount: 2, name: { value: "b" } },
      ],
    }),
    [
      { label: "a!", twice: 2 },
      { label: "b!", twice: 4 },
    ],
  );
  assert.deepEqual(
    await write(counted, schema, {
      select: { amount: "amount" },
      set: { amount: { add: ["amount", 10] } },
      update: "events",
      where: { eq: ["name", { value: "a" }] },
    }),
    [{ amount: 11 }],
  );
  // No read back: one statement per row written, besides the transaction's own.
  const writes = statements.filter((sql) => /^(INSERT|UPDATE|SELECT)/.test(sql));
  assert.equal(writes.length, 3, writes.join("\n"));
  // Without select, rows that write the same columns share one INSERT.
  statements.length = 0;
  assert.equal(
    await write(
      counted,
      schema,
      {
        create: "events",
        values: [
          { amount: 3, name: { param: "name" } },
          { amount: 4, name: { param: "name" } },
          { amount: 5, name: { value: "d" } },
        ],
      },
      { name: "c" },
    ),
    3,
  );
  assert.equal(statements.filter((sql) => sql.startsWith("INSERT")).length, 1);
  assert.equal(
    await write(executor, schema, {
      delete: "events",
      where: { in: ["name", [{ value: "c" }, { value: "d" }]] },
    }),
    3,
  );

  assert.deepEqual(
    checkMutation(schema, {
      create: "events",
      select: { n: { count: "/events" } },
      values: { amount: 1, name: { value: "a" } },
    }).issues,
    [
      {
        location: ["select", "n", "count"],
        message:
          "✗ '/events': 'events' has no key: the select of a create or an update reads the columns of the written row only",
      },
    ],
  );
  assert.deepEqual(
    await read(executor, schema, {
      events: { from: "events", orderBy: [{ asc: "name" }], select: { amount: "amount" } },
    }),
    { events: [{ amount: 11 }, { amount: 2 }] },
  );
};
