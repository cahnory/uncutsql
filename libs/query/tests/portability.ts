// The same definitions give the same results on SQLite and PostgreSQL. PostgreSQL's text columns
// use an ICU collation, as a database created with a locale does (the test server's is "C"):
// what depends on the collation only agrees when the definition targets both dialects.
import assert from "node:assert/strict";

import { Effect } from "effect";

import { checkQuery } from "../src/define.ts";
import { runQuery } from "../src/execute.ts";
import type { GraphExecutor, GraphSchema, SqlDialect } from "../src/index.ts";

const table = (collate: string) => `
CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT${collate} NOT NULL, n INTEGER NOT NULL);
CREATE TABLE notes (item_id INTEGER NOT NULL REFERENCES items (id), body TEXT${collate} NOT NULL);`;

export const portabilitySql = {
  postgresql: table(' COLLATE "en-x-icu"'),
  sqlite: table(""),
};

// Inserted out of key order, names that sort apart by bytes and by a locale.
export const portabilitySeed = `
INSERT INTO items (id, name, n) VALUES (3, 'b', 7), (1, 'B', 0), (2, 'é', 7), (5, 'a', 10), (4, 'Z', 3);
INSERT INTO notes (item_id, body) VALUES (3, 'zz'), (3, 'Aa'), (3, 'aa'), (1, 'b');`;

const both: readonly SqlDialect[] = ["sqlite", "postgresql"];

const read = (
  executor: GraphExecutor,
  schema: GraphSchema,
  definition: unknown,
  targets: readonly SqlDialect[] = both,
) => {
  const checked = checkQuery(schema, definition, targets);
  assert.deepEqual(checked.issues, []);
  return Effect.runPromise(runQuery(executor, checked, {}));
};

const names = (rows: unknown) =>
  (rows as { readonly i: readonly { readonly name: string }[] }).i.map(({ name }) => name);

export const portability = async (executor: GraphExecutor, schema: GraphSchema): Promise<void> => {
  // Text is ordered by its bytes when the definition targets several dialects.
  const byName = { i: { from: "items", orderBy: [{ asc: "name" }], select: { name: "name" } } };
  assert.deepEqual(names(await read(executor, schema, byName)), ["B", "Z", "a", "b", "é"]);
  assert.deepEqual(
    await read(executor, schema, {
      i: { from: "items", select: { name: "name" }, where: { lt: ["name", { value: "a" }] } },
    }),
    { i: [{ name: "B" }, { name: "Z" }] },
  );
  assert.deepEqual(
    await read(executor, schema, { high: { max: "/items/name" }, low: { min: "/items/name" } }),
    { high: "é", low: "B" },
  );
  // A value set whose rows have no key is ordered by its values.
  assert.deepEqual(
    await read(executor, schema, {
      i: { from: "items", select: { bodies: "notes/body" }, where: { eq: ["id", 3] } },
    }),
    { i: { bodies: ["Aa", "aa", "zz"] } },
  );
  // One target keeps the order of its database: PostgreSQL's collation here.
  if (executor.dialect === "postgresql") {
    assert.deepEqual(names(await read(executor, schema, byName, ["postgresql"])), [
      "a",
      "b",
      "B",
      "é",
      "Z",
    ]);
  }

  // Rows come in the order of their key, without an orderBy and among equal sort keys.
  assert.deepEqual(
    await read(executor, schema, { i: { from: "items", select: { id: "id" } } }, [
      executor.dialect,
    ]),
    { i: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }] },
  );
  assert.deepEqual(
    await read(executor, schema, {
      i: { from: "items", orderBy: [{ desc: "n" }], select: { id: "id", n: "n" } },
    }),
    {
      i: [
        { id: 5, n: 10 },
        { id: 2, n: 7 },
        { id: 3, n: 7 },
        { id: 4, n: 3 },
        { id: 1, n: 0 },
      ],
    },
  );

  // Dividing by zero gives NULL (PostgreSQL would fail the statement); integers divide whole.
  assert.deepEqual(
    await read(executor, schema, {
      i: {
        from: "items",
        select: { half: { div: ["n", 2] }, ratio: { div: [10, "n"] } },
        where: { lte: ["id", 2] },
      },
    }),
    {
      i: [
        { half: 0, ratio: null },
        { half: 3, ratio: 1 },
      ],
    },
  );

  // A boolean reads `true` or `false` in a text.
  assert.deepEqual(
    await read(executor, schema, {
      i: {
        from: "items",
        select: { label: { concat: ["name", { value: ": " }, { gt: ["n", 5] }] } },
        where: { lte: ["id", 2] },
      },
    }),
    { i: [{ label: "B: false" }, { label: "é: true" }] },
  );
};
