import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { diffEnums } from "../src/diff.ts";
import {
  checkManagedScope,
  decodeDatabaseSchema,
  diffDatabases,
  enumObjects,
  planDatabaseMigration,
  planDownMigration,
  tableKey,
  validateDatabase,
} from "../src/index.ts";
import type { DatabaseEnum, DatabaseMigration, DatabaseSchema } from "../src/index.ts";

const type = (name: string, values: readonly string[], schema = "public"): DatabaseEnum => ({
  identity: { name, schema },
  name,
  values,
});
const namespaces = [{ identity: { name: "public" }, name: "public", options: {} }];
const model = (...enums: DatabaseEnum[]): DatabaseSchema => ({ enums, namespaces, tables: [] });
const codes = (database: DatabaseSchema) =>
  validateDatabase(database, "after").map((item) => item.code);
const decode = (value: unknown) => Effect.runSync(Effect.result(decodeDatabaseSchema(value)));

test("decodes managed and external enums, empty lists and labels that differ in case or spaces", () => {
  const database: DatabaseSchema = {
    ...model(type("status", ["a", "A", " a ", ""]), type("empty", [])),
    externals: { enums: [type("role", ["admin"], "auth")] },
  };
  assert.deepEqual(Effect.runSync(decodeDatabaseSchema(database)), database);
  assert.deepEqual(validateDatabase(database, "after"), []);
});

test("existing models and locks decode unchanged", () => {
  for (const database of [{ tables: [] }, { externals: {}, namespaces, tables: [] }]) {
    assert.equal(Effect.runSync(decodeDatabaseSchema(database)), database);
  }
});

test("decoding refuses repeated labels, other values and unknown fields", () => {
  const status = type("status", ["a"]);
  for (const [item, path] of [
    [{ ...status, values: ["a", "a"] }, ".values[1]"],
    [{ ...status, values: ["a", 1] }, ".values[1]"],
    [{ ...status, values: "a" }, ".values"],
    [{ identity: status.identity, name: "status" }, ".values"],
    [{ ...status, owner: "x" }, ".owner"],
  ] as const) {
    for (const [database, prefix] of [
      [{ enums: [item], tables: [] }, "$database.enums[0]"],
      [{ externals: { enums: [item] }, tables: [] }, "$database.externals.enums[0]"],
    ] as const) {
      const result = decode(database);
      assert.ok(Result.isFailure(result));
      assert.equal(result.failure.path, `${prefix}${path}`);
    }
  }
});

test("validates duplicate enums among managed and external ones", () => {
  const status = type("status", ["a"]);
  assert.deepEqual(codes(model(status, status)), ["DuplicateEnum"]);
  assert.deepEqual(
    codes({ ...model(type("status", [], "auth")), namespaces: [] as never }).filter(
      (code) => code === "DuplicateEnum",
    ),
    [],
  );
  const external = type("status", ["a"], "auth");
  assert.deepEqual(codes({ enums: [external], externals: { enums: [external] }, tables: [] }), [
    "DuplicateEnum",
  ]);
  assert.deepEqual(codes({ externals: { enums: [external, external] }, tables: [] }), [
    "DuplicateExternal",
  ]);
  assert.deepEqual(codes(model(status, type("status", [], "other"))), ["UndeclaredNamespace"]);
});

test("validates repeated values and namespaces", () => {
  const repeated = type("status", ["a", "b", "a"]);
  assert.deepEqual(codes(model(repeated)), ["DuplicateEnumValue"]);
  assert.deepEqual(codes({ externals: { enums: [repeated] }, tables: [] }), ["DuplicateEnumValue"]);
  assert.deepEqual(codes(model(type("status", [], "app"))), ["UndeclaredNamespace"]);
  assert.deepEqual(codes({ ...model(), externals: { enums: [type("role", [], "auth")] } }), []);
  assert.deepEqual(codes({ ...model(), externals: { enums: [type("role", [])] } }), [
    "ExternalInManagedNamespace",
  ]);
});

test("the managed scope covers the namespaces of enums", () => {
  const database: DatabaseSchema = {
    enums: [type("status", [], "app")],
    namespaces: [...namespaces, { identity: { name: "app" }, name: "app", options: {} }],
    tables: [],
  };
  assert.deepEqual(
    checkManagedScope(database, {
      names: ["public"],
      rules: { noun: "Schema", predefined: ["public"] },
    }).map((item) => item.code),
    ["UnmanagedSchema"],
  );
});

test("lists enums of the models once by key", () => {
  assert.deepEqual(
    enumObjects(model(type("status", [])), {
      externals: { enums: [type("role", [], "auth")] },
      tables: [],
    }).map((item) => item.label),
    ["Enum public.status", "External enum auth.role"],
  );
});

test("diffs enums by key: added, removed, changed labels and order", () => {
  const before = model(type("same", ["a"]), type("gone", []), type("grown", ["a"]), type("o", []));
  const after = model(
    type("same", ["a"]),
    type("new", []),
    type("grown", ["a", "b"]),
    type("o", []),
  );
  assert.deepEqual(diffEnums(before, after), [
    { _tag: "EnumRemoved", enum: type("gone", []) },
    { _tag: "EnumAdded", enum: type("new", []) },
    {
      _tag: "EnumChanged",
      after: type("grown", ["a", "b"]),
      before: type("grown", ["a"]),
      values: [],
    },
  ]);
  const reordered = diffEnums(model(type("o", ["a", "b"])), model(type("o", ["b", "a"])));
  assert.deepEqual(
    reordered.map((change) => change._tag),
    ["EnumChanged"],
  );
  assert.deepEqual(Effect.runSync(diffDatabases(before, after)).changes, diffEnums(before, after));
});

test("diffs explicit enum and value renames", () => {
  const status = type("status", ["a", "b"]);
  const state = type("state", ["x", "b"]);
  const kind = type("kind", ["k", "l"]);
  const nextKind = type("kind", ["K", "l"]);
  const renames = {
    enums: new Map([[tableKey(status.identity), state.identity]]),
    values: new Map([
      [tableKey(status.identity), new Map([["a", "x"]])],
      [tableKey(kind.identity), new Map([["k", "K"]])],
    ]),
  };
  assert.deepEqual(diffEnums(model(status, kind), model(state, nextKind), renames), [
    { _tag: "EnumRenamed", after: state, before: status, values: [{ after: "x", before: "a" }] },
    { _tag: "EnumChanged", after: nextKind, before: kind, values: [{ after: "K", before: "k" }] },
  ]);
});

test("a rename frees its name and replaces the removed enum that had the target name", () => {
  const a = type("a", ["1"]);
  const b = type("b", ["2"]);
  const renames = { enums: new Map([[tableKey(a.identity), b.identity]]), values: new Map() };
  assert.deepEqual(
    diffEnums(model(a, b), model(type("b", ["1"]), type("a", [])), renames).map((change) => [
      change._tag,
      "enum" in change ? change.enum.name : change.before.name,
    ]),
    [
      ["EnumRemoved", "b"],
      ["EnumRenamed", "a"],
      ["EnumAdded", "a"],
    ],
  );
});

test("external enums never produce changes", () => {
  const before: DatabaseSchema = { externals: { enums: [type("r", ["a"], "auth")] }, tables: [] };
  const after: DatabaseSchema = { externals: { enums: [type("s", ["b"], "auth")] }, tables: [] };
  assert.deepEqual(Effect.runSync(diffDatabases(before, after)).changes, []);
});

test("plans enum procedures and reverses all four", () => {
  const created = type("created", []);
  const dropped = type("dropped", []);
  const status = type("status", ["a"]);
  const state = type("state", ["x"]);
  const kind = type("kind", ["k"]);
  const nextKind = type("kind", ["K", "l"]);
  const values = [{ after: "x", before: "a" }];
  const kindValues = [{ after: "K", before: "k" }];
  const up = planDatabaseMigration({
    changes: [
      { _tag: "EnumAdded", enum: created },
      { _tag: "EnumRemoved", enum: dropped },
      { _tag: "EnumRenamed", after: state, before: status, values },
      { _tag: "EnumChanged", after: nextKind, before: kind, values: kindValues },
    ],
  });
  assert.deepEqual(up.procedures, [
    { _tag: "CreateEnum", enum: created },
    { _tag: "DropEnum", enum: dropped },
    { _tag: "RenameEnum", after: state, before: status, values },
    { _tag: "AlterEnum", after: nextKind, before: kind, values: kindValues },
  ]);
  const down = planDownMigration(up) as DatabaseMigration;
  assert.deepEqual(down.procedures, [
    { _tag: "DropEnum", enum: created },
    { _tag: "CreateEnum", enum: dropped },
    { _tag: "RenameEnum", after: status, before: state, values: [{ after: "a", before: "x" }] },
    { _tag: "AlterEnum", after: kind, before: nextKind, values: [{ after: "k", before: "K" }] },
  ]);
});
