// ADR 0029 Decision 2: comments are compared apart from their objects, after renames are paired.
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
  validateDatabase,
} from "../src/index.ts";
import type { CommentTarget, Constraint, DatabaseSchema, MigrationDecision } from "../src/index.ts";

const id = (name: string) => ({ name, schema: "public" });
const check: Constraint = { kind: "Check", properties: { sql: "a > 0" } };
const column = (name: string, comment?: string) => ({
  constraints: [],
  dataType: "integer",
  key: name,
  name,
  ...(comment === undefined ? {} : { comment }),
});

/** A model with one object of each commentable kind; `text` names the objects that have one. */
const model = (
  text: (kind: string) => string | undefined,
  names: { column?: string; enum?: string; sequence?: string; table?: string } = {},
): DatabaseSchema => {
  const note = (kind: string) => {
    const comment = text(kind);
    return comment === undefined ? {} : { comment };
  };
  const table = names.table ?? "t";
  const viewColumn = text("viewColumn");
  return {
    enums: [
      { identity: id(names.enum ?? "e"), name: names.enum ?? "e", values: ["x"], ...note("enum") },
    ],
    extensions: [{ name: "x", ...note("extension") }],
    functions: [
      { definition: {}, identity: id("f"), name: "f", signature: ["integer"], ...note("function") },
    ],
    namespaces: [
      { identity: { name: "public" }, name: "public", options: {}, ...note("namespace") },
    ],
    sequences: [
      {
        definition: {},
        identity: id(names.sequence ?? "s"),
        name: names.sequence ?? "s",
        owner: { column: names.column ?? "a", table: id(table) },
        ...note("sequence"),
      },
    ],
    tables: [
      {
        columns: [column(names.column ?? "a", text("column"))],
        constraints: [{ ...check, ...note("constraint") }],
        identity: id(table),
        indexes: [
          { key: "i", name: "i", terms: ["a"], unique: false, where: null, ...note("index") },
        ],
        name: table,
        options: {},
        ...note("table"),
      },
    ],
    triggers: [
      {
        definition: {},
        identity: id("g"),
        name: "g",
        scope: "target",
        target: id(table),
        ...note("trigger"),
      },
    ],
    views: [
      {
        identity: id("v"),
        name: "v",
        query: "q",
        ...note("view"),
        ...(viewColumn === undefined ? {} : { columnComments: { a: viewColumn } }),
      },
    ],
  };
};
const none = () => undefined;
const only = (kind: string, comment: string) => (item: string) =>
  item === kind ? comment : undefined;
const diff = (before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.runSync(diffDatabases(before, after)).changes;
const decoded = (value: unknown) => Effect.runSync(Effect.result(decodeDatabaseSchema(value)));

const targets: Readonly<Record<string, CommentTarget>> = {
  column: { column: "a", kind: "column", table: id("t") },
  constraint: { constraint: check, kind: "constraint", table: id("t") },
  enum: { identity: id("e"), kind: "enum" },
  extension: { kind: "extension", name: "x" },
  function: { identity: id("f"), kind: "function", signature: ["integer"] },
  index: { index: "i", kind: "index", table: id("t") },
  namespace: { identity: { name: "public" }, kind: "namespace" },
  sequence: { identity: id("s"), kind: "sequence" },
  table: { identity: id("t"), kind: "table" },
  trigger: { kind: "trigger", name: "g", target: id("t") },
  view: { identity: id("v"), kind: "view" },
  viewColumn: { column: "a", kind: "viewColumn", view: id("v") },
};

for (const [kind, target] of Object.entries(targets)) {
  test(`a comment-only change of a ${kind} is one change and one SetComment`, () => {
    const before = model(only(kind, "old"));
    const after = model(only(kind, "new"));
    assert.ok(Result.isSuccess(decoded(after)));
    assert.deepEqual(diff(before, after), [
      { _tag: "CommentChanged", after: "new", before: "old", target },
    ]);
    assert.deepEqual(diff(model(none), after), [{ _tag: "CommentChanged", after: "new", target }]);
    const up = planDatabaseMigration({ changes: diff(before, model(none)) });
    assert.deepEqual(up.procedures, [{ _tag: "SetComment", before: "old", target }]);
    assert.deepEqual(planDownMigration(up), {
      down: { recreated: [] },
      procedures: [{ _tag: "SetComment", after: "old", target }],
    });
    assert.deepEqual(diff(after, after), []);
  });

  test(`decoding refuses an empty ${kind} comment`, () => {
    assert.ok(Result.isFailure(decoded(model(only(kind, "")))));
  });
}

test("models without comments decode unchanged", () => {
  const value = JSON.parse(JSON.stringify(model(none))) as unknown;
  const result = decoded(value);
  assert.ok(Result.isSuccess(result));
  assert.equal(result.success, value);
});

test("added and removed objects have no comment change", () => {
  const full = model((kind) => kind);
  const empty: DatabaseSchema = { namespaces: full.namespaces!, tables: [] };
  for (const changes of [diff(empty, full), diff(full, empty)]) {
    assert.ok(changes.every((change) => change._tag !== "CommentChanged"));
  }
});

test("a column comment does not change a renamed column's constraints", () => {
  const table = (name: string, comment: string): DatabaseSchema => ({
    tables: [
      {
        columns: [{ ...column(name), constraints: [{ ...check, comment }] }],
        constraints: [],
        identity: id("t"),
        name: "t",
        options: {},
      },
    ],
  });
  const before = table("a", "old");
  const after = table("b", "new");
  const pending = Effect.runSync(prepareMigrationDecisions(before, after));
  const resolved = Effect.runSync(
    resolveMigrationDecisions(before, after, {
      ...pending,
      decisions: pending.decisions.map((item) => ({
        ...item,
        resolution: { action: "rename", target: "b" },
      })),
    }),
  ).diff.changes;
  assert.deepEqual(
    resolved.map(
      (change) =>
        change._tag === "TableChanged" &&
        change.changes.map((item) => "fields" in item && item.fields),
    ),
    [[[]], false],
  );
  assert.deepEqual(resolved[1], {
    _tag: "CommentChanged",
    after: "new",
    before: "old",
    target: { constraint: check, kind: "constraint", table: id("t") },
  });
});

const renamed = { column: "b", enum: "e2", sequence: "s2", table: "u" };
const resolveRenames = (before: DatabaseSchema, after: DatabaseSchema) => {
  const rename = (decision: MigrationDecision, target: string) => ({
    ...decision,
    resolution: { action: "rename" as const, target },
  });
  const pending = Effect.runSync(prepareMigrationDecisions(before, after));
  const roots = pending.decisions.map((item) =>
    rename(item, "enum" in item ? renamed.enum : renamed.table),
  );
  const first = Effect.runSync(
    Effect.flip(resolveMigrationDecisions(before, after, { ...pending, decisions: roots })),
  );
  assert.ok("pending" in first);
  const decisions = first.pending.decisions.map((item) =>
    item.resolution.action === "pending" ? rename(item, renamed.column) : item,
  );
  return Effect.runSync(resolveMigrationDecisions(before, after, { ...pending, decisions })).diff;
};

test("unchanged comments follow table, column, sequence and enum renames", () => {
  const all = (kind: string) => kind;
  const resolved = resolveRenames(model(all), model(all, renamed));
  assert.ok(resolved.changes.every((change) => change._tag !== "CommentChanged"));
});

test("comment changes across renames name the after objects, and the down plan the before ones", () => {
  const resolved = resolveRenames(
    model(() => "old"),
    model(() => "new", renamed),
  );
  const up = planDatabaseMigration(resolved);
  const set = (migration: typeof up) =>
    new Map(
      migration.procedures.flatMap((step) =>
        step._tag === "SetComment" ? [[step.target.kind, step] as const] : [],
      ),
    );
  // A function has no rename: a changed signature or name is a removal and an addition.
  const after: Readonly<Record<string, CommentTarget>> = {
    ...targets,
    column: { column: "b", kind: "column", table: id("u") },
    constraint: { constraint: check, kind: "constraint", table: id("u") },
    enum: { identity: id("e2"), kind: "enum" },
    index: { index: "i", kind: "index", table: id("u") },
    sequence: { identity: id("s2"), kind: "sequence" },
    table: { identity: id("u"), kind: "table" },
    trigger: { kind: "trigger", name: "g", target: id("u") },
  };
  assert.deepEqual(
    Object.fromEntries([...set(up)].map(([kind, step]) => [kind, step.target])),
    after,
  );
  const down = planDownMigration(up);
  assert.ok(typeof down !== "string", String(down));
  for (const [kind, step] of set(down)) {
    assert.deepEqual(step, {
      _tag: "SetComment",
      after: "old",
      before: "new",
      target: targets[kind],
    });
  }
  assert.equal(set(down).size, Object.keys(targets).length);
});

test("a function under another name carries its comment with its creation", () => {
  const fn = (name: string): DatabaseSchema => ({
    functions: [{ comment: "c", definition: {}, identity: id(name), name, signature: [] }],
    tables: [],
  });
  assert.deepEqual(
    diff(fn("f"), fn("h")).map((change) => change._tag),
    ["FunctionRemoved", "FunctionAdded"],
  );
});

test("a comment on an external object is ExternalComment", () => {
  const diagnostics = validateDatabase(
    {
      externals: {
        tables: [
          {
            columns: [column("a", "c")],
            constraints: [],
            identity: { name: "t", schema: "ext" },
            name: "t",
            options: {},
          },
        ],
      },
      tables: [],
    },
    "after",
  );
  assert.deepEqual(
    diagnostics.map((item) => item.code),
    ["ExternalComment"],
  );
});
