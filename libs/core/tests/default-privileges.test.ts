// ADR 0074 Decision 6: default privileges, in the core model.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import {
  decodeDatabaseSchema,
  diffDatabases,
  planDatabaseMigration,
  planDownMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
} from "../src/index.ts";
import type {
  DatabaseDefaultPrivileges,
  DatabasePrivilegeItem,
  DatabaseSchema,
  MigrationDecision,
} from "../src/index.ts";

const select: DatabasePrivilegeItem = {
  grantable: false,
  grantee: "app",
  grantor: "owner",
  privilege: "SELECT",
};
const insert: DatabasePrivilegeItem = { ...select, privilege: "INSERT" };
const entry = (
  items: readonly DatabasePrivilegeItem[],
  more: Partial<DatabaseDefaultPrivileges> = {},
): DatabaseDefaultPrivileges => ({ items, objects: "tables", role: "owner", ...more });

const model = (...defaultPrivileges: DatabaseDefaultPrivileges[]): DatabaseSchema => ({
  defaultPrivileges,
  tables: [],
});
const empty: DatabaseSchema = { tables: [] };
const diff = (before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.runSync(diffDatabases(before, after)).changes;
const plan = (before: DatabaseSchema, after: DatabaseSchema) =>
  planDatabaseMigration(Effect.runSync(diffDatabases(before, after)));

test("diff adds, removes and changes default privileges, comparing items as sets", () => {
  const before = entry([select]);
  const after = entry([select, insert]);
  assert.deepEqual(diff(empty, model(before)), [
    { _tag: "DefaultPrivilegesAdded", defaultPrivileges: before },
  ]);
  assert.deepEqual(diff(model(before), empty), [
    { _tag: "DefaultPrivilegesRemoved", defaultPrivileges: before },
  ]);
  assert.deepEqual(diff(model(before), model(after)), [
    { _tag: "DefaultPrivilegesChanged", after, before },
  ]);
  assert.deepEqual(diff(model(after), model(entry([insert, select, select]))), []);
  assert.deepEqual(diff(empty, model()), []);
});

test("entries are paired by role, schema and object kind", () => {
  for (const other of [
    entry([select], { role: "other" }),
    entry([select], { schema: "public" }),
    entry([select], { objects: "sequences" }),
  ]) {
    assert.deepEqual(
      diff(model(entry([select])), model(other)).map((change) => change._tag),
      ["DefaultPrivilegesRemoved", "DefaultPrivilegesAdded"],
    );
  }
});

test("default privileges plan one procedure per change, and down swaps the sides", () => {
  const scoped = { objects: "tables", role: "owner", schema: "s" } as const;
  const cases: [DatabaseSchema, DatabaseSchema, object, object][] = [
    [
      model(entry([select], scoped)),
      model(entry([insert], scoped)),
      { after: [insert], before: [select] },
      { after: [select], before: [insert] },
    ],
    [empty, model(entry([], scoped)), { after: [] }, { before: [] }],
    [model(entry([select], scoped)), empty, { before: [select] }, { after: [select] }],
  ];
  for (const [before, after, up, reverted] of cases) {
    const planned = plan(before, after);
    assert.deepEqual(planned.procedures, [{ _tag: "SetDefaultPrivileges", ...scoped, ...up }]);
    const down = planDownMigration(planned);
    assert.ok(typeof down !== "string");
    assert.deepEqual(down.procedures, [{ _tag: "SetDefaultPrivileges", ...scoped, ...reverted }]);
  }
});

test("the reviewer's renames keep default privilege changes exactly once", () => {
  const typed = (name: string, items: readonly DatabasePrivilegeItem[]): DatabaseSchema => ({
    defaultPrivileges: [entry(items)],
    namespaces: [{ identity: { name: "public" }, name: "public", options: {} }],
    tables: [],
    types: [
      {
        definition: { attributes: ["x"] },
        identity: { name, schema: "public" },
        kind: "composite",
        name,
      },
    ],
  });
  const before = typed("t", [select]);
  const after = typed("u", [insert]);
  const support = { typeAttributes: () => ["x"], usesType: () => false } as never;
  const document = Effect.runSync(prepareMigrationDecisions(before, after, support));
  const answered = {
    ...document,
    decisions: document.decisions.map(
      (item) => ({ ...item, resolution: { action: "rename", target: "u" } }) as MigrationDecision,
    ),
  };
  const { diff: resolved } = Effect.runSync(
    resolveMigrationDecisions(before, after, answered, support),
  );
  assert.deepEqual(
    resolved.changes.filter((change) => change._tag.startsWith("DefaultPrivileges")),
    [{ _tag: "DefaultPrivilegesChanged", after: entry([insert]), before: entry([select]) }],
  );
});

test("decoding round-trips default privileges and checks them exactly", () => {
  const decode = (defaultPrivileges: unknown) =>
    Effect.runSync(Effect.result(decodeDatabaseSchema({ defaultPrivileges, tables: [] })));
  const valid = [entry([select]), entry([], { objects: "largeObjects", schema: "s" })];
  const decoded = decode(valid);
  assert.ok(Result.isSuccess(decoded));
  assert.deepEqual(decoded.success.defaultPrivileges, valid);
  for (const [value, path] of [
    [[{ ...entry([]), extra: 1 }], "defaultPrivileges[0].extra"],
    [[entry([], { objects: "views" as never })], "defaultPrivileges[0].objects"],
    [[entry([], { role: 1 as never })], "defaultPrivileges[0].role"],
    [[entry([], { schema: 1 as never })], "defaultPrivileges[0].schema"],
    [[entry([{ ...select, extra: 1 } as never])], "items[0].extra"],
  ] as const) {
    const failed = decode(value);
    assert.ok(Result.isFailure(failed));
    assert.ok(failed.failure.message.includes(path), `${path}: ${failed.failure.message}`);
  }
});
