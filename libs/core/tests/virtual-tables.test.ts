// ADR 0077 Decision 6.1: virtual tables in the core model.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import {
  decodeDatabaseSchema,
  describeChange,
  diffDatabases,
  planDatabaseMigration,
  planDownMigration,
  validateDatabase,
} from "../src/index.ts";
import type { DatabaseSchema, DatabaseVirtualTable } from "../src/index.ts";

const identity = { name: "docs", schema: "main" };
const docs: DatabaseVirtualTable = {
  columns: [{ key: "body", name: "body" }],
  definition: { arguments: ["body"] },
  identity,
  module: "fts5",
  name: "docs",
};
const model = (...virtualTables: DatabaseVirtualTable[]): DatabaseSchema => ({
  tables: [],
  ...(virtualTables.length ? { virtualTables } : {}),
});
const diff = (before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.runSync(diffDatabases(before, after)).changes;

test("virtual tables decode with strict fields, and absent equals empty", () => {
  const hidden = { ...docs, columns: [{ hidden: true as const, key: "rank", name: "rank" }] };
  const { columns: _, ...unknown } = docs;
  for (const value of [model(docs), model(hidden), model(unknown), model()]) {
    assert.deepEqual(
      Effect.runSync(decodeDatabaseSchema(JSON.parse(JSON.stringify(value)))),
      value,
    );
  }
  for (const bad of [
    {},
    [{ ...docs, comment: "x" }],
    [{ ...docs, module: 1 }],
    [{ ...docs, definition: [] }],
    [{ ...docs, identity: { schema: "main" } }],
    [{ ...docs, columns: [{ name: "a" }] }],
    [{ ...docs, columns: [{ hidden: false, key: "a", name: "a" }] }],
    [{ ...docs, columns: [{ key: "a", name: "a", type: "text" }] }],
  ]) {
    assert.throws(() => Effect.runSync(decodeDatabaseSchema({ tables: [], virtualTables: bad })));
  }
  assert.deepEqual(diff({ tables: [], virtualTables: [] }, model()), []);
});

test("diff compares module and definition by identity, and ignores columns", () => {
  assert.deepEqual(diff(model(), model(docs)), [{ _tag: "VirtualTableAdded", virtualTable: docs }]);
  assert.deepEqual(diff(model(docs), model()), [
    { _tag: "VirtualTableRemoved", virtualTable: docs },
  ]);
  assert.deepEqual(diff(model(docs), model({ ...docs, columns: [] })), []);
  for (const changed of [
    { ...docs, definition: { arguments: ["title"] } },
    { ...docs, module: "fts4" },
  ]) {
    const changes = diff(model(docs), model(changed));
    assert.deepEqual(changes, [{ _tag: "VirtualTableChanged", after: changed, before: docs }]);
    assert.equal(describeChange(changes[0]!), `VirtualTableChanged ${JSON.stringify(identity)}`);
  }
});

test("virtual tables share the relation name space, and take no trigger", () => {
  const codes = (database: DatabaseSchema) =>
    validateDatabase(database, "after").map((item) => item.code);
  const table = { columns: [], constraints: [], identity, name: "docs", options: {} };
  const view = { identity, name: "docs", query: null };
  assert.deepEqual(codes(model(docs)), []);
  assert.deepEqual(codes({ ...model(docs), tables: [table] }), ["RelationNameCollision"]);
  assert.deepEqual(codes({ ...model(docs), views: [view] }), ["RelationNameCollision"]);
  assert.deepEqual(codes(model(docs, docs)), ["RelationNameCollision"]);
  assert.deepEqual(codes({ ...model(docs), namespaces: [] }), ["UndeclaredNamespace"]);
  const trigger = { definition: null, identity, name: "docs", target: identity };
  assert.deepEqual(codes({ ...model(docs), triggers: [trigger] }), ["UnknownTriggerTarget"]);
});

test("migration procedures create, drop and replace virtual tables, and down reverses them", () => {
  const changed = { ...docs, module: "fts4" };
  const plan = (before: DatabaseSchema, after: DatabaseSchema) =>
    planDatabaseMigration(Effect.runSync(diffDatabases(before, after)));
  assert.deepEqual(plan(model(), model(docs)).procedures, [
    { _tag: "CreateVirtualTable", virtualTable: docs },
  ]);
  assert.deepEqual(plan(model(docs), model()).procedures, [
    { _tag: "DropVirtualTable", virtualTable: docs },
  ]);
  assert.deepEqual(plan(model(docs), model(changed)).procedures, [
    { _tag: "ReplaceVirtualTable", after: changed, before: docs },
  ]);
  const down = planDownMigration(plan(model(), model(docs)));
  assert.ok(typeof down !== "string");
  assert.deepEqual(down.procedures, [{ _tag: "DropVirtualTable", virtualTable: docs }]);
  // A recreation discards the rows unless it was answered `migrate` (ADR 0077, decision F).
  assert.equal(
    planDownMigration(plan(model(docs), model(changed))),
    "The up migration recreated virtual table docs without its data.",
  );
  const back = planDownMigration({
    ...plan(model(docs), model(changed)),
    migrations: [{ table: identity }],
  });
  assert.ok(typeof back !== "string");
  assert.deepEqual(back.procedures, [
    { _tag: "ReplaceVirtualTable", after: docs, before: changed },
  ]);
});
