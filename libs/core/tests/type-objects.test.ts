import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { diffCollations, diffDomains, diffTypeObjects } from "../src/diff.ts";
import {
  decodeDatabaseSchema,
  diffDatabases,
  planDatabaseMigration,
  planDownMigration,
  tableKey,
} from "../src/index.ts";
import type {
  DatabaseCollation,
  DatabaseDomain,
  DatabaseSchema,
  DatabaseType,
  TableIdentity,
} from "../src/index.ts";

const identity = (name: string): TableIdentity => ({ name, schema: "public" });
const type = (name: string, definition = {}, kind: DatabaseType["kind"] = "composite") =>
  ({ definition, identity: identity(name), kind, name }) satisfies DatabaseType;
const entry = (name: string, definition = {}) =>
  ({ definition, identity: identity(name), name }) satisfies DatabaseDomain & DatabaseCollation;
const model = (extra: Partial<DatabaseSchema>): DatabaseSchema => ({ tables: [], ...extra });
const diff = (before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.runSync(diffDatabases(before, after)).changes;
const tags = (before: DatabaseSchema, after: DatabaseSchema) =>
  diff(before, after).map((c) => c._tag);

test("absent and empty lists are the same and decode unchanged", () => {
  assert.deepEqual(diff(model({}), model({ collations: [], domains: [], types: [] })), []);
  const database = model({
    collations: [entry("c", { "postgresql:provider": "icu" })],
    domains: [{ ...entry("d"), comment: "d" }],
    types: [type("t", { "postgresql:attributes": [["a", "integer"]] })],
  });
  assert.deepEqual(Effect.runSync(decodeDatabaseSchema(database)), database);
  assert.deepEqual(
    Effect.runSync(decodeDatabaseSchema(JSON.parse(JSON.stringify(database)))),
    database,
  );
});

test("decoding refuses a malformed type, domain or collation", () => {
  for (const database of [
    model({ types: [{ ...type("t"), kind: "enum" }] as never }),
    model({ types: [{ ...type("t"), extra: 1 }] as never }),
    model({ domains: [{ ...entry("d"), kind: "base" }] as never }),
    model({ collations: [{ ...entry("c"), definition: 1 }] as never }),
    model({ types: "t" as never }),
  ]) {
    assert.ok(Result.isFailure(Effect.runSync(Effect.result(decodeDatabaseSchema(database)))));
  }
});

test("diff reports added, removed and changed type objects", () => {
  const before = model({
    collations: [entry("c", { a: 1 })],
    domains: [entry("d", { a: 1 })],
    types: [type("gone"), type("kept", { a: 1 }), type("same")],
  });
  const after = model({
    collations: [entry("c", { a: 2 })],
    domains: [entry("d", { a: 2 }), entry("new")],
    types: [type("kept", { a: 2 }), type("same"), type("fresh", {}, "range")],
  });
  assert.deepEqual(tags(before, after), [
    "CollationChanged",
    "TypeRemoved",
    "TypeAdded",
    "TypeChanged",
    "DomainAdded",
    "DomainChanged",
  ]);
});

test("a kind or comment change is a change", () => {
  const base = model({ types: [type("t", {}, "shell")] });
  assert.deepEqual(tags(base, model({ types: [type("t", {}, "base")] })), ["TypeChanged"]);
  assert.deepEqual(tags(base, model({ types: [{ ...type("t", {}, "shell"), comment: "c" }] })), [
    "TypeChanged",
  ]);
  assert.deepEqual(
    tags(model({ domains: [entry("d")] }), model({ domains: [{ ...entry("d"), comment: "c" }] })),
    ["DomainChanged"],
  );
});

test("renames pair the entries when supplied, with or without a change", () => {
  const before = model({
    collations: [entry("c")],
    domains: [entry("d")],
    types: [type("a", { x: 1 })],
  });
  const after = model({
    collations: [entry("f")],
    domains: [entry("e")],
    types: [type("b", { x: 1 })],
  });
  const renames = {
    collations: new Map([[tableKey(identity("c")), identity("f")]]),
    domains: new Map([[tableKey(identity("d")), identity("e")]]),
    types: new Map([[tableKey(identity("a")), identity("b")]]),
  };
  assert.deepEqual(
    diffTypeObjects(before, after, renames).map((c) => c._tag),
    ["TypeRenamed"],
  );
  assert.deepEqual(
    diffDomains(before, after, renames).map((c) => c._tag),
    ["DomainRenamed"],
  );
  assert.deepEqual(
    diffCollations(before, after, renames).map((c) => c._tag),
    ["CollationRenamed"],
  );
  assert.deepEqual(tags(before, after), [
    "CollationRemoved",
    "CollationAdded",
    "TypeRemoved",
    "TypeAdded",
    "DomainRemoved",
    "DomainAdded",
  ]);
});

test("changes plan as procedures", () => {
  const procedures = planDatabaseMigration({
    changes: diff(model({ types: [type("a")] }), model({ domains: [entry("d")] })),
  }).procedures;
  assert.deepEqual(
    procedures.map((p) => p._tag),
    ["DropType", "CreateDomain"],
  );
});

test("the down migration reverses the type, domain and collation procedures", () => {
  const up = planDatabaseMigration({
    changes: diff(
      model({ collations: [entry("c")], types: [type("a")] }),
      model({ domains: [entry("d")], types: [type("a", { k: 1 }), type("b")] }),
    ),
  });
  const down = planDownMigration(up);
  assert.ok(typeof down !== "string", String(down));
  assert.deepEqual(
    down.procedures.map((p) => p._tag),
    up.procedures
      .map((p) => p._tag)
      .map((tag) =>
        tag.startsWith("Create")
          ? tag.replace("Create", "Drop")
          : tag.startsWith("Drop")
            ? tag.replace("Drop", "Create")
            : tag,
      ),
  );
});
