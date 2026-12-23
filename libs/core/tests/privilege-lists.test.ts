// ADR 0074 Decision 5: privileges, in the core model.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { diffPrivileges } from "../src/diff.ts";
import {
  decodeDatabaseSchema,
  diffDatabases,
  planDatabaseMigration,
  planDownMigration,
  prepareMigrationDecisions,
  privilegeObjects,
  resolveMigrationDecisions,
} from "../src/index.ts";
import type {
  CommentTarget,
  DatabasePrivilegeItem,
  DatabasePrivileges,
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
const id = (name: string) => ({ name, schema: "public" });
const table: CommentTarget = { identity: id("t"), kind: "table" };
const list = (
  items: readonly DatabasePrivilegeItem[],
  target: CommentTarget = table,
): DatabasePrivileges => ({ items, target });

const model = (...privileges: DatabasePrivileges[]): DatabaseSchema => ({ privileges, tables: [] });
const empty: DatabaseSchema = { tables: [] };
const diff = (before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.runSync(diffDatabases(before, after)).changes;
const plan = (before: DatabaseSchema, after: DatabaseSchema) =>
  planDatabaseMigration(Effect.runSync(diffDatabases(before, after)));
const down = (before: DatabaseSchema, after: DatabaseSchema) => {
  const reverted = planDownMigration(plan(before, after));
  assert.ok(typeof reverted !== "string");
  return reverted.procedures;
};

test("diff adds, removes and changes access lists, comparing items as sets", () => {
  const before = list([select]);
  const after = list([select, insert]);
  assert.deepEqual(diff(empty, model(before)), [{ _tag: "PrivilegesAdded", privileges: before }]);
  assert.deepEqual(diff(model(before), empty), [{ _tag: "PrivilegesRemoved", privileges: before }]);
  assert.deepEqual(diff(model(before), model(after)), [
    { _tag: "PrivilegesChanged", after, before },
  ]);
  const grantable = list([{ ...select, grantable: true }]);
  assert.deepEqual(diff(model(before), model(grantable)), [
    { _tag: "PrivilegesChanged", after: grantable, before },
  ]);
  assert.deepEqual(diff(model(after), model(list([insert, select, select]))), []);
});

test("an empty access list is a value, distinct from an absent one", () => {
  const revoked = list([]);
  assert.deepEqual(plan(empty, model(revoked)).procedures, [
    { _tag: "SetPrivileges", after: [], target: table },
  ]);
  assert.deepEqual(plan(model(revoked), empty).procedures, [
    { _tag: "SetPrivileges", before: [], target: table },
  ]);
  assert.deepEqual(diff(model(revoked), model(revoked)), []);
});

test("privileges plan SetPrivileges procedures, and down swaps the sides", () => {
  assert.deepEqual(plan(model(list([select])), model(list([insert]))).procedures, [
    { _tag: "SetPrivileges", after: [insert], before: [select], target: table },
  ]);
  assert.deepEqual(down(model(list([select])), model(list([insert]))), [
    { _tag: "SetPrivileges", after: [select], before: [insert], target: table },
  ]);
  assert.deepEqual(down(empty, model(list([select]))), [
    { _tag: "SetPrivileges", before: [select], target: table },
  ]);
  assert.deepEqual(down(model(list([select])), empty), [
    { _tag: "SetPrivileges", after: [select], target: table },
  ]);
});

const column = (tableName: string, name: string): CommentTarget => ({
  column: name,
  kind: "column",
  table: id(tableName),
});
const named = (kind: "domain" | "enum" | "sequence" | "table" | "type", name: string) =>
  ({ identity: id(name), kind }) satisfies CommentTarget;

const renamed = (tag: string, from: string, to: string, changes: unknown[] = []) =>
  ({ _tag: tag, after: { identity: id(to) }, before: { identity: id(from) }, changes }) as never;
const columnRename = { _tag: "ColumnRenamed", after: { key: "b" }, before: { key: "a" } };

test("diff pairs access lists across renames", () => {
  const cases: [never, CommentTarget, CommentTarget][] = [
    [renamed("TableRenamed", "t", "u"), named("table", "t"), named("table", "u")],
    [renamed("TableChanged", "t", "t", [columnRename]), column("t", "a"), column("t", "b")],
    [renamed("TableRenamed", "t", "u", [columnRename]), column("t", "a"), column("u", "b")],
    // The row type follows its table.
    [renamed("TableRenamed", "t", "u"), named("type", "t"), named("type", "u")],
    [renamed("SequenceRenamed", "t", "u"), named("sequence", "t"), named("sequence", "u")],
    [renamed("EnumRenamed", "t", "u"), named("enum", "t"), named("enum", "u")],
    [renamed("TypeRenamed", "t", "u"), named("type", "t"), named("type", "u")],
    [renamed("DomainRenamed", "t", "u"), named("domain", "t"), named("domain", "u")],
  ];
  for (const [change, from, to] of cases) {
    const before = model(list([select], from));
    assert.deepEqual(diffPrivileges(before, model(list([select], to)), [change]), []);
    assert.deepEqual(diffPrivileges(before, model(list([insert], to)), [change]), [
      { _tag: "PrivilegesChanged", after: list([insert], to), before: list([select], to) },
    ]);
    assert.deepEqual(diffPrivileges(before, empty, [change]), [
      { _tag: "PrivilegesRemoved", privileges: list([select], to) },
    ]);
  }
});

test("down names a renamed object as before the migration", () => {
  const rename = (tag: "RenameDomain" | "RenameTable" | "RenameType") => {
    const side = (name: string) => ({ columns: [], constraints: [], identity: id(name), name });
    return { _tag: tag, after: side("u"), before: side("t"), changes: [] } as never;
  };
  for (const [procedure, kind] of [
    [rename("RenameDomain"), "domain"],
    [rename("RenameType"), "type"],
    [rename("RenameTable"), "type"],
  ] as const) {
    const reverted = planDownMigration({
      procedures: [procedure, { _tag: "SetPrivileges", after: [select], target: named(kind, "u") }],
    });
    assert.ok(typeof reverted !== "string");
    assert.deepEqual(
      reverted.procedures.find((step) => step._tag === "SetPrivileges"),
      { _tag: "SetPrivileges", before: [select], target: named(kind, "t") },
    );
  }
});

test("lists are paired again after the reviewer's renames", () => {
  const typed = (name: string, items: readonly DatabasePrivilegeItem[]): DatabaseSchema => ({
    namespaces: [{ identity: { name: "public" }, name: "public", options: {} }],
    privileges: [list(items, named("type", name))],
    tables: [],
    types: [{ definition: { attributes: ["x"] }, identity: id(name), kind: "composite", name }],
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
    resolved.changes.filter((change) => change._tag.startsWith("Privileges")),
    [
      {
        _tag: "PrivilegesChanged",
        after: list([insert], named("type", "u")),
        before: list([select], named("type", "u")),
      },
    ],
  );
});

test("privilegeObjects lists each object once", () => {
  assert.deepEqual(
    privilegeObjects(
      [model(list([select])), model(list([], column("t", "a")))],
      [{ target: table }],
    ).map(({ description }) => description),
    ["table public.t", "column public.t.a"],
  );
});

test("decoding checks access lists exactly", () => {
  const failure = (privileges: unknown) => {
    const decoded = Effect.runSync(Effect.result(decodeDatabaseSchema({ privileges, tables: [] })));
    return Result.isFailure(decoded) ? decoded.failure.message : undefined;
  };
  assert.equal(failure([list([select]), list([], column("t", "a"))]), undefined);
  for (const [value, path] of [
    [[{ target: table }], "items"],
    [[{ ...list([]), extra: 1 }], "privileges[0]"],
    [[list([{ ...select, grantable: "no" as never }])], "items[0].grantable"],
    [[list([{ ...select, extra: 1 } as never])], "items[0]"],
    [[list([{ grantable: false, grantee: "a", grantor: "b" } as never])], "items[0].privilege"],
    [[list([], { kind: "publication", name: "p" })], "target.kind"],
  ] as const) {
    assert.ok(failure(value)?.includes(path), `${path}: ${failure(value)}`);
  }
});
