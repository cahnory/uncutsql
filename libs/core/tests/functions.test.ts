// ADR 0023 Decision 1: functions keyed by schema, name and signature.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import {
  decodeDatabaseSchema,
  diffDatabases,
  functionKey,
  functionLabel,
  planDatabaseMigration,
  planDownMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
  validateDatabase,
} from "../src/index.ts";
import type { DatabaseFunction, DatabaseSchema } from "../src/index.ts";

const fn = (
  name: string,
  signature: readonly string[] = ["integer"],
  options: { body?: string; schema?: string } = {},
): DatabaseFunction => ({
  definition: { body: options.body ?? "select 1", language: "sql" },
  identity: { name, schema: options.schema ?? "public" },
  name,
  signature,
});
const model = (functions: DatabaseFunction[]): DatabaseSchema => ({ functions, tables: [] });
const diff = (before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.runSync(diffDatabases(before, after));
const tags = (before: DatabaseSchema, after: DatabaseSchema) =>
  diff(before, after).changes.map((change) => change._tag);
const codes = (database: DatabaseSchema) =>
  validateDatabase(database, "after").map((item) => item.code);

test("the key and label include the signature", () => {
  assert.equal(functionKey(fn("f")), '[null,"public","f",["integer"]]');
  assert.notEqual(functionKey(fn("f", ["integer"])), functionKey(fn("f", ["text"])));
  assert.equal(functionLabel(fn("f", ["integer", "text"])), "public.f(integer, text)");
  assert.equal(functionLabel(fn("f", [])), "public.f()");
});

test("functions decode with strict fields, and absent equals empty", () => {
  const value = model([fn("f")]);
  assert.deepEqual(Effect.runSync(decodeDatabaseSchema(JSON.parse(JSON.stringify(value)))), value);
  assert.deepEqual(tags({ tables: [] }, { functions: [], tables: [] }), []);
  for (const [bad, path] of [
    [{ functions: [{ ...fn("f"), extra: 1 }], tables: [] }, "extra"],
    [{ functions: [{ ...fn("f"), signature: "integer" }], tables: [] }, "signature"],
    [{ functions: [{ ...fn("f"), definition: [] }], tables: [] }, "definition"],
    [
      { functions: [{ identity: { name: "f" }, name: "f", signature: [] }], tables: [] },
      "definition",
    ],
    [{ functions: "bad", tables: [] }, "database.functions"],
  ] as const) {
    assert.throws(
      () => Effect.runSync(decodeDatabaseSchema(bad)),
      new RegExp(path.replace(/\./g, "\\.")),
    );
  }
});

test("validation reports duplicate functions and undeclared namespaces, not overloads", () => {
  assert.deepEqual(codes(model([fn("f"), fn("f")])), ["DuplicateFunction"]);
  assert.deepEqual(codes(model([fn("f", ["integer"]), fn("f", ["text"])])), []);
  // A function shares no namespace with relations.
  const table = {
    columns: [],
    constraints: [],
    identity: { name: "f", schema: "public" },
    name: "f",
    options: {},
  };
  assert.deepEqual(codes({ functions: [fn("f")], tables: [table] }), []);
  const namespaces = [{ identity: { name: "public" }, name: "public", options: {} }];
  assert.deepEqual(
    codes({ functions: [fn("f", ["integer"], { schema: "other" })], namespaces, tables: [] }),
    ["UndeclaredNamespace"],
  );
  assert.throws(() => diff(model([fn("f"), fn("f")]), model([])), /Duplicate function/);
});

test("added, removed and changed functions map to their procedures, without renames", () => {
  const f = fn("f");
  const changed = fn("f", ["integer"], { body: "select 2" });
  assert.deepEqual(planDatabaseMigration(diff(model([]), model([f]))).procedures, [
    { _tag: "CreateFunction", function: f },
  ]);
  assert.deepEqual(planDatabaseMigration(diff(model([f]), model([]))).procedures, [
    { _tag: "DropFunction", function: f },
  ]);
  assert.deepEqual(planDatabaseMigration(diff(model([f]), model([changed]))).procedures, [
    { _tag: "ReplaceFunction", after: changed, before: f },
  ]);
  // Key order of the definition is not semantic.
  assert.deepEqual(
    tags(
      model([{ ...f, definition: { a: "1", b: "2" } }]),
      model([{ ...f, definition: { ["b"]: "2", ["a"]: "1" } }]),
    ),
    [],
  );
  // A changed signature or name is a removal plus an addition.
  assert.deepEqual(tags(model([f]), model([fn("f", ["text"])])), [
    "FunctionRemoved",
    "FunctionAdded",
  ]);
  assert.deepEqual(tags(model([f]), model([fn("g")])), ["FunctionRemoved", "FunctionAdded"]);
  assert.deepEqual(tags(model([fn("f", ["integer"]), fn("f", ["text"])]), model([f])), [
    "FunctionRemoved",
  ]);
});

test("the down migration swaps the function procedures", () => {
  const f = fn("f");
  const changed = fn("f", ["integer"], { body: "select 2" });
  const down = (before: DatabaseSchema, after: DatabaseSchema) =>
    planDownMigration(planDatabaseMigration(diff(before, after)));
  assert.deepEqual(down(model([]), model([f])), {
    down: { recreated: [] },
    procedures: [{ _tag: "DropFunction", function: f }],
  });
  assert.deepEqual(down(model([f]), model([])), {
    down: { recreated: [] },
    procedures: [{ _tag: "CreateFunction", function: f }],
  });
  assert.deepEqual(down(model([f]), model([changed])), {
    down: { recreated: [] },
    procedures: [{ _tag: "ReplaceFunction", after: f, before: changed }],
  });
});

test("function changes never enter the decision file and pass through resolution", () => {
  const before = model([fn("f"), fn("g")]);
  const after = model([fn("f", ["integer"], { body: "select 2" }), fn("h")]);
  const pending = Effect.runSync(prepareMigrationDecisions(before, after));
  assert.deepEqual(pending.decisions, []);
  const resolved = Effect.runSync(resolveMigrationDecisions(before, after, pending));
  assert.deepEqual(resolved.diff, diff(before, after));
  assert.deepEqual(
    resolved.diff.changes.map((change) => change._tag),
    ["FunctionRemoved", "FunctionChanged", "FunctionAdded"],
  );
});
