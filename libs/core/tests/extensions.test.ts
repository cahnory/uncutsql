// ADR 0026 Decision 2: extensions in the core model.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import {
  decodeDatabaseSchema,
  diffDatabases,
  extensionObjects,
  planDatabaseMigration,
  planDownMigration,
  validateDatabase,
} from "../src/index.ts";
import type { DatabaseExtension, DatabaseSchema } from "../src/index.ts";

const namespaces = (...names: string[]) =>
  names.map((name) => ({ identity: { name }, name, options: {} }));
const citext: DatabaseExtension = { name: "citext", schema: "public" };
const vector: DatabaseExtension = { name: "vector", schema: "extensions", version: "0.8.0" };
const model = (
  extensions: readonly DatabaseExtension[],
  external: readonly DatabaseExtension[] = [],
): DatabaseSchema => ({
  extensions,
  externals: { extensions: external },
  namespaces: namespaces("public"),
  tables: [],
});
const diff = (before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.runSync(diffDatabases(before, after));

test("extensions decode with strict fields, and absent equals empty", () => {
  for (const value of [
    model([citext, { name: "bare" }], [vector]),
    { extensions: [], externals: { extensions: [] }, tables: [] },
    { tables: [] },
  ]) {
    assert.deepEqual(
      Effect.runSync(decodeDatabaseSchema(JSON.parse(JSON.stringify(value)))),
      value,
    );
  }
  for (const [bad, path] of [
    [{ extensions: {}, tables: [] }, "$database.extensions"],
    [{ extensions: [{ schema: "public" }], tables: [] }, "extensions[0].name"],
    [{ extensions: [{ name: "a", schema: 1 }], tables: [] }, "extensions[0].schema"],
    [{ extensions: [{ name: "a", version: null }], tables: [] }, "extensions[0].version"],
    [{ extensions: [{ cascade: true, name: "a" }], tables: [] }, "extensions[0].cascade"],
    [{ externals: { extensions: [{ name: 1 }] }, tables: [] }, "externals.extensions[0].name"],
  ] as const) {
    assert.throws(
      () => Effect.runSync(decodeDatabaseSchema(bad)),
      (error: Error) => error.message.includes(path),
      path,
    );
  }
});

const codes = (value: DatabaseSchema) =>
  validateDatabase(value, "after").map(({ code, message }) => [code, message]);

test("extension validation", () => {
  assert.deepEqual(codes(model([citext], [vector])), []);
  assert.deepEqual(codes(model([citext, citext])), [
    ["DuplicateExtension", "Duplicate extension citext"],
  ]);
  assert.deepEqual(codes(model([], [vector, vector])), [
    ["DuplicateExternal", "Duplicate extension vector"],
  ]);
  assert.deepEqual(codes(model([citext], [{ name: "citext", schema: "extensions" }])), [
    ["DuplicateExtension", "Extension citext is both managed and external"],
  ]);
  assert.deepEqual(codes(model([vector])), [
    [
      "UndeclaredNamespace",
      'Extension vector belongs to undeclared namespace [null,"extensions"]; declare an extension that another tool installs with DECLARE EXTERNAL EXTENSION',
    ],
  ]);
  assert.deepEqual(codes(model([], [citext])), [
    [
      "ExternalInManagedNamespace",
      "External extension citext is in managed schema public; declare it with CREATE EXTENSION",
    ],
  ]);
  // Without declared namespaces, no namespace check runs.
  assert.deepEqual(codes({ extensions: [vector], tables: [] }), []);
});

test("diff compares extensions by name", () => {
  const empty: DatabaseSchema = { tables: [] };
  const one = (extension: DatabaseExtension): DatabaseSchema => ({
    extensions: [extension],
    tables: [],
  });
  const pinned = { ...citext, version: "1.6" };
  const updated = { ...citext, version: "1.8" };
  assert.deepEqual(diff(empty, one(citext)).changes, [
    { _tag: "ExtensionAdded", extension: citext },
  ]);
  assert.deepEqual(diff(one(citext), empty).changes, [
    { _tag: "ExtensionRemoved", extension: citext },
  ]);
  for (const before of [pinned, citext]) {
    assert.deepEqual(diff(one(before), one(updated)).changes, [
      { _tag: "ExtensionVersionChanged", after: updated, before },
    ]);
  }
  assert.deepEqual(diff(one(pinned), one(citext)).changes, []);
  assert.deepEqual(diff(one(pinned), one(pinned)).changes, []);
  const moved = { ...citext, schema: "other" };
  assert.deepEqual(diff(one(citext), one(moved)).changes, [
    { _tag: "ExtensionSchemaChanged", after: moved, before: citext },
  ]);
  assert.deepEqual(diff({ extensions: [], tables: [] }, empty).changes, []);
});

test("diff ignores external extensions", () => {
  for (const [before, after] of [
    [model([]), model([], [vector])],
    [model([], [vector]), model([])],
    [model([], [vector]), model([], [{ ...vector, schema: "other", version: "9" }])],
  ] as const) {
    assert.deepEqual(diff(before, after).changes, []);
  }
});

test("extension procedures, and their down migrations", () => {
  const pinned = { ...citext, version: "1.6" };
  const updated = { ...citext, version: "1.8" };
  const up = planDatabaseMigration(diff(model([pinned]), model([updated, { name: "hstore" }])));
  assert.deepEqual(
    up.procedures.map((step) => step._tag),
    ["UpdateExtension", "CreateExtension"],
  );
  assert.equal(planDownMigration(up), "extension citext cannot be downgraded from 1.8 to 1.6");
  const down = planDownMigration(planDatabaseMigration(diff(model([]), model([citext]))));
  assert.deepEqual(down, {
    down: { recreated: [] },
    procedures: [{ _tag: "DropExtension", extension: citext }],
  });
  const moved = { ...citext, schema: "other" };
  assert.deepEqual(
    planDownMigration({ procedures: [{ _tag: "MoveExtension", after: moved, before: citext }] }),
    {
      down: { recreated: [] },
      procedures: [{ _tag: "MoveExtension", after: citext, before: moved }],
    },
  );
});

test("extensionObjects lists managed and external extensions once by name", () => {
  assert.deepEqual(extensionObjects(model([citext], [vector]), model([citext])), [citext, vector]);
  assert.deepEqual(extensionObjects({ tables: [] }), []);
});
