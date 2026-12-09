import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import {
  decodeDatabaseSchema,
  diffDatabases,
  planDatabaseMigration,
  planDownMigration,
  SchemaModelError,
  validateDatabase,
} from "../src/index.ts";
import type {
  DatabaseNamespace,
  DatabaseSchema,
  DatabaseTable,
  DatabaseTrigger,
  DatabaseView,
  TableIdentity,
} from "../src/index.ts";
import { namespaceKey, namespaceOf } from "../src/model.ts";

const namespace = (name: string, options = {}, catalog?: string): DatabaseNamespace => ({
  identity: catalog === undefined ? { name } : { catalog, name },
  name,
  options,
});
const table = (identity: TableIdentity): DatabaseTable => ({
  columns: [{ constraints: [], dataType: "integer", key: "id", name: "id" }],
  constraints: [],
  identity,
  name: identity.name,
  options: {},
});
const view = (identity: TableIdentity): DatabaseView => ({
  identity,
  name: identity.name,
  query: "q",
});
const trigger = (identity: TableIdentity, target: TableIdentity): DatabaseTrigger => ({
  definition: null,
  identity,
  name: identity.name,
  target,
});
const decode = (value: unknown) => Effect.runSync(Effect.result(decodeDatabaseSchema(value)));

test("namespace keys and containment follow the identity schema level", () => {
  assert.equal(namespaceKey({ name: "a" }), '[null,"a"]');
  assert.equal(namespaceKey({ catalog: "c", name: "a" }), '["c","a"]');
  assert.deepEqual(namespaceOf({ name: "t", schema: "a" }), { name: "a" });
  assert.equal(Object.hasOwn(namespaceOf({ name: "t", schema: "a" })!, "catalog"), false);
  assert.deepEqual(namespaceOf({ catalog: "c", name: "t", schema: "a" }), {
    catalog: "c",
    name: "a",
  });
  assert.equal(namespaceOf({ catalog: "c", name: "t" }), undefined);
});

test("namespaces decode when present and absent, and malformed entries fail by path", () => {
  const model = {
    namespaces: [
      { identity: { name: "app" }, name: "App", options: { "vendor:predefined": true } },
      { identity: { catalog: "db", name: "audit" }, name: "audit", options: {} },
    ],
    tables: [],
  };
  assert.equal(Effect.runSync(decodeDatabaseSchema(model)), model);
  assert.ok(Result.isSuccess(decode({ tables: [] })));
  const entry = { identity: { name: "app" }, name: "app", options: {} };
  for (const [value, path] of [
    [{ namespaces: {}, tables: [] }, "$database.namespaces"],
    [{ namespaces: [{ ...entry, extra: 1 }], tables: [] }, "$database.namespaces[0].extra"],
    [
      { namespaces: [{ ...entry, identity: { name: "app", schema: "x" } }], tables: [] },
      "$database.namespaces[0].identity.schema",
    ],
    [
      { namespaces: [{ ...entry, identity: { name: 1 } }], tables: [] },
      "$database.namespaces[0].identity.name",
    ],
    [
      { namespaces: [{ ...entry, identity: { catalog: 1, name: "app" } }], tables: [] },
      "$database.namespaces[0].identity.catalog",
    ],
    [{ namespaces: [{ ...entry, name: 1 }], tables: [] }, "$database.namespaces[0].name"],
    [{ namespaces: [{ ...entry, options: [] }], tables: [] }, "$database.namespaces[0].options"],
    [
      { namespaces: [{ ...entry, options: { bad: Number.NaN } }], tables: [] },
      "$database.namespaces[0].options.bad",
    ],
    [
      { namespaces: [{ identity: { name: "app" }, options: {} }], tables: [] },
      "$database.namespaces[0].name",
    ],
  ] as const) {
    const result = decode(value);
    assert.ok(Result.isFailure(result));
    assert.ok(result.failure instanceof SchemaModelError);
    assert.equal(result.failure.path, path);
  }
});

test("validation reports duplicate namespaces whether or not objects are declared", () => {
  const diagnostics = validateDatabase(
    { namespaces: [namespace("app", {}, "db"), namespace("app", { x: 1 }, "db")], tables: [] },
    "after",
  );
  assert.deepEqual(
    diagnostics.map((item) => [item.code, item.table]),
    [["DuplicateNamespace", { catalog: "db", name: "app" }]],
  );
  assert.deepEqual(
    validateDatabase(
      { namespaces: [namespace("app"), namespace("app", {}, "db")], tables: [] },
      "after",
    ),
    [],
  );
});

test("undeclared namespaces are reported only when the model declares namespaces", () => {
  const inApp = { name: "t", schema: "app" };
  const inOther = { name: "u", schema: "other" };
  const unqualified = { name: "v" };
  const objects = {
    tables: [table(inApp), table(inOther), table(unqualified)],
    triggers: [
      trigger({ name: "g", schema: "app" }, inOther),
      trigger({ name: "h", schema: "lost" }, inApp),
    ],
    views: [view({ name: "w", schema: "nowhere" })],
  };
  assert.deepEqual(validateDatabase(objects, "before"), []);
  const diagnostics = validateDatabase({ ...objects, namespaces: [namespace("app")] }, "after");
  assert.deepEqual(
    diagnostics.map((item) => [item.code, item.table, item.side]),
    [
      ["UndeclaredNamespace", inOther, "after"],
      ["UndeclaredNamespace", { name: "w", schema: "nowhere" }, "after"],
      ["UndeclaredNamespace", { name: "g", schema: "app" }, "after"],
      ["UndeclaredNamespace", { name: "h", schema: "lost" }, "after"],
    ],
  );
  assert.match(diagnostics[2]!.message, /Target of trigger/);
  // Catalogs are part of the namespace identity.
  assert.equal(
    validateDatabase(
      {
        namespaces: [namespace("app")],
        tables: [table({ catalog: "db", name: "t", schema: "app" })],
      },
      "after",
    )[0]!.code,
    "UndeclaredNamespace",
  );
  assert.deepEqual(validateDatabase({ namespaces: [], tables: [table(unqualified)] }, "after"), []);
});

test("diff fails on namespace diagnostics", () => {
  const result = Effect.runSync(
    Effect.result(
      diffDatabases(
        { tables: [] },
        { namespaces: [], tables: [table({ name: "t", schema: "a" })] },
      ),
    ),
  );
  assert.ok(Result.isFailure(result));
  assert.equal(result.failure.diagnostics[0]!.code, "UndeclaredNamespace");
});

test("namespace diffs list added, removed and changed namespaces only", () => {
  const before: DatabaseSchema = {
    namespaces: [namespace("kept"), namespace("gone"), namespace("tuned", { "vendor:a": 1 })],
    tables: [table({ name: "t", schema: "gone" })],
  };
  const after: DatabaseSchema = {
    namespaces: [namespace("kept"), namespace("tuned", { "vendor:a": 2 }), namespace("new")],
    tables: [table({ name: "t", schema: "new" })],
  };
  const changes = Effect.runSync(diffDatabases(before, after)).changes;
  assert.deepEqual(changes, [
    { _tag: "NamespaceRemoved", namespace: namespace("gone") },
    {
      _tag: "NamespaceChanged",
      after: namespace("tuned", { "vendor:a": 2 }),
      before: namespace("tuned", { "vendor:a": 1 }),
    },
    { _tag: "NamespaceAdded", namespace: namespace("new") },
    {
      _tag: "TableRemoved",
      definition: before.tables[0],
      table: before.tables[0]!.identity,
    },
    { _tag: "TableAdded", definition: after.tables[0], table: after.tables[0]!.identity },
  ]);
  // Absent is treated as empty; option key order is not semantic.
  assert.deepEqual(
    Effect.runSync(diffDatabases({ tables: [] }, { namespaces: [namespace("a")], tables: [] }))
      .changes,
    [{ _tag: "NamespaceAdded", namespace: namespace("a") }],
  );
  assert.deepEqual(
    Effect.runSync(
      diffDatabases(
        { namespaces: [namespace("a", { x: 1, y: 2 })], tables: [] },
        {
          namespaces: [
            namespace(
              "a",
              Object.fromEntries([
                ["y", 2],
                ["x", 1],
              ]),
            ),
          ],
          tables: [],
        },
      ),
    ).changes,
    [],
  );
  assert.deepEqual(
    Effect.runSync(diffDatabases({ namespaces: [], tables: [] }, { tables: [] })).changes,
    [],
  );
});

test("namespace changes map to procedures and invert in the down migration", () => {
  const changed = { after: namespace("t", { v: 2 }), before: namespace("t", { v: 1 }) };
  const up = planDatabaseMigration({
    changes: [
      { _tag: "NamespaceAdded", namespace: namespace("a") },
      { _tag: "NamespaceRemoved", namespace: namespace("r") },
      { _tag: "NamespaceChanged", ...changed },
    ],
  });
  assert.deepEqual(up.procedures, [
    { _tag: "CreateNamespace", namespace: namespace("a") },
    { _tag: "DropNamespace", namespace: namespace("r") },
    { _tag: "AlterNamespace", ...changed },
  ]);
  assert.deepEqual(planDownMigration(up), {
    down: { recreated: [] },
    procedures: [
      { _tag: "DropNamespace", namespace: namespace("a") },
      { _tag: "CreateNamespace", namespace: namespace("r") },
      { _tag: "AlterNamespace", after: changed.before, before: changed.after },
    ],
  });
});
