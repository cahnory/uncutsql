import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import {
  decodeDatabaseSchema,
  diffDatabases,
  planDatabaseMigration,
  planDownMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
  validateDatabase,
} from "../src/index.ts";
import type {
  DatabaseColumn,
  DatabaseSchema,
  DatabaseSequence,
  DatabaseTable,
  SequenceOwner,
} from "../src/index.ts";

const column = (key: string): DatabaseColumn => ({
  constraints: [],
  dataType: "integer",
  key,
  name: key,
});
const table = (name: string, ...keys: string[]): DatabaseTable => ({
  columns: (keys.length ? keys : ["id"]).map(column),
  constraints: [],
  identity: { name, schema: "public" },
  name,
  options: {},
});
const owner = (name: string, key = "id"): SequenceOwner => ({
  column: key,
  table: { name, schema: "public" },
});
const sequence = (
  name: string,
  options: {
    definition?: DatabaseSequence["definition"];
    owner?: SequenceOwner;
    schema?: string;
  } = {},
): DatabaseSequence => ({
  definition: options.definition ?? { dataType: "bigint" },
  identity: { name, schema: options.schema ?? "public" },
  name,
  ...(options.owner ? { owner: options.owner } : {}),
});
const model = (sequences: DatabaseSequence[], ...tables: DatabaseTable[]): DatabaseSchema => ({
  sequences,
  tables,
});
const diff = (before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.runSync(diffDatabases(before, after));
const tags = (before: DatabaseSchema, after: DatabaseSchema) =>
  diff(before, after).changes.map((change) => change._tag);
const codes = (database: DatabaseSchema) =>
  validateDatabase(database, "after").map((item) => item.code);

test("sequences decode with strict fields, and absent equals empty", () => {
  const value = model([sequence("s", { owner: owner("t") })], table("t"));
  assert.deepEqual(Effect.runSync(decodeDatabaseSchema(JSON.parse(JSON.stringify(value)))), value);
  assert.deepEqual(tags({ tables: [] }, { sequences: [], tables: [] }), []);
  for (const [bad, path] of [
    [{ sequences: [{ ...sequence("s"), extra: 1 }], tables: [] }, "extra"],
    [{ sequences: [{ ...sequence("s"), owner: { column: "id" } }], tables: [] }, "owner.table"],
    [
      { sequences: [{ ...sequence("s"), owner: { ...owner("t"), extra: 1 } }], tables: [] },
      "owner.extra",
    ],
    [{ sequences: [{ ...sequence("s"), definition: [] }], tables: [] }, "definition"],
    [{ sequences: "bad", tables: [] }, "database.sequences"],
  ] as const) {
    assert.throws(
      () => Effect.runSync(decodeDatabaseSchema(bad)),
      new RegExp(path.replace(/\./g, "\\.")),
    );
  }
});

test("validation reports duplicate sequences, undeclared namespaces and undeclared owners", () => {
  assert.deepEqual(codes(model([sequence("s"), sequence("s")])), ["DuplicateSequence"]);
  assert.deepEqual(codes(model([sequence("s", { owner: owner("t") })], table("t"))), []);
  assert.deepEqual(codes(model([sequence("s", { owner: owner("missing") })], table("t"))), [
    "UndeclaredSequenceOwner",
  ]);
  assert.deepEqual(codes(model([sequence("s", { owner: owner("t", "nope") })], table("t"))), [
    "UndeclaredSequenceOwner",
  ]);
  const namespaces = [{ identity: { name: "public" }, name: "public", options: {} }];
  assert.deepEqual(
    codes({ namespaces, sequences: [sequence("s", { schema: "other" })], tables: [] }),
    ["UndeclaredNamespace"],
  );
  const foreign = { ...table("t"), identity: { name: "t", schema: "other" } };
  assert.deepEqual(
    codes({
      namespaces,
      sequences: [sequence("s", { owner: { column: "id", table: foreign.identity } })],
      tables: [foreign],
    }),
    ["UndeclaredNamespace", "UndeclaredNamespace"],
  );
  assert.throws(() => diff(model([sequence("s"), sequence("s")]), model([])), /Duplicate sequence/);
});

test("added, removed and changed sequences map to their procedures", () => {
  const s = sequence("s");
  const changed = sequence("s", { definition: { dataType: "bigint", increment: "2" } });
  const owned = sequence("s", { owner: owner("t") });
  const t = table("t");
  assert.deepEqual(planDatabaseMigration(diff(model([]), model([s]))).procedures, [
    { _tag: "CreateSequence", sequence: s },
  ]);
  assert.deepEqual(planDatabaseMigration(diff(model([s]), model([]))).procedures, [
    { _tag: "DropSequence", sequence: s },
  ]);
  assert.deepEqual(planDatabaseMigration(diff(model([s]), model([changed]))).procedures, [
    { _tag: "AlterSequence", after: changed, before: s },
  ]);
  // Key order of the definition is not semantic.
  assert.deepEqual(
    tags(
      model([sequence("s", { definition: { a: "1", b: "2" } })]),
      model([sequence("s", { definition: { a: "1", b: "2" } })]),
    ),
    [],
  );
  // An owner change is a change; so is gaining or losing an owner.
  assert.deepEqual(tags(model([s], t), model([owned], t)), ["SequenceChanged"]);
  assert.deepEqual(tags(model([owned], t), model([s], t)), ["SequenceChanged"]);
  assert.deepEqual(
    tags(
      model([owned], t, table("u")),
      model([sequence("s", { owner: owner("u") })], t, table("u")),
    ),
    ["SequenceChanged"],
  );
  assert.deepEqual(tags(model([owned], t), model([owned], t)), []);
});

test("an owner moves a sequence to a new name as a rename, with or without a definition change", () => {
  const t = table("t");
  const before = model([sequence("old", { owner: owner("t") })], t);
  for (const definition of [{ dataType: "bigint" }, { dataType: "integer", start: "5" }]) {
    const after = sequence("new", { definition, owner: owner("t") });
    const changes = diff(before, model([after], t)).changes;
    assert.deepEqual(
      changes.map((change) => change._tag),
      ["SequenceRenamed"],
    );
    assert.deepEqual(planDatabaseMigration({ changes }).procedures, [
      { _tag: "RenameSequence", after, before: before.sequences![0] },
    ]);
  }
});

test("sequences do not pair when unowned, ambiguous, or in different namespaces", () => {
  const t = table("t", "id", "other");
  const added = (...items: DatabaseSequence[]) => model(items, t);
  const unowned = tags(added(sequence("a")), added(sequence("b")));
  assert.deepEqual(unowned, ["SequenceRemoved", "SequenceAdded"]);
  const two = tags(
    added(sequence("a", { owner: owner("t") }), sequence("b", { owner: owner("t") })),
    added(sequence("c", { owner: owner("t") })),
  );
  assert.deepEqual(two, ["SequenceRemoved", "SequenceRemoved", "SequenceAdded"]);
  const otherColumn = tags(
    added(sequence("a", { owner: owner("t") })),
    added(sequence("b", { owner: owner("t", "other") })),
  );
  assert.deepEqual(otherColumn, ["SequenceRemoved", "SequenceAdded"]);
  const otherSchema = tags(
    added(sequence("a", { owner: owner("t") })),
    added(sequence("b", { owner: owner("t"), schema: "elsewhere" })),
  );
  assert.deepEqual(otherSchema, ["SequenceRemoved", "SequenceAdded"]);
});

const renameAll = (before: DatabaseSchema, after: DatabaseSchema) => {
  const pending = Effect.runSync(prepareMigrationDecisions(before, after));
  return Effect.runSync(
    resolveMigrationDecisions(before, after, {
      ...pending,
      decisions: pending.decisions.map((item) => ({
        ...item,
        resolution: { action: "rename", target: item.candidates[0] },
      })),
    }),
  ).diff;
};

test("owners are compared after the table renames the reviewer decided", () => {
  const before = model([sequence("s", { owner: owner("old") })], table("old"));
  const kept = model([sequence("s", { owner: owner("new") })], table("new"));
  // Without a rename decision the owner differs.
  assert.deepEqual(tags(before, kept), ["TableRemoved", "TableAdded", "SequenceChanged"]);
  // The table rename carries the owned sequence: nothing changes for it.
  assert.deepEqual(
    renameAll(before, kept).changes.map((change) => change._tag),
    ["TableRenamed"],
  );
  // A renamed table and a renamed sequence: the sequence is renamed, not recreated.
  const renamed = model([sequence("s2", { owner: owner("new") })], table("new"));
  assert.deepEqual(
    renameAll(before, renamed).changes.map((change) => change._tag),
    ["TableRenamed", "SequenceRenamed"],
  );
});

test("owners are compared after the column renames the reviewer decided", () => {
  const before = model([sequence("s", { owner: owner("t", "a") })], table("t", "a"));
  const kept = model([sequence("s", { owner: owner("t", "b") })], table("t", "b"));
  assert.deepEqual(
    renameAll(before, kept).changes.map((change) => change._tag),
    ["TableChanged"],
  );
  const renamed = model([sequence("s2", { owner: owner("t", "b") })], table("t", "b"));
  assert.deepEqual(
    renameAll(before, renamed).changes.map((change) => change._tag),
    ["TableChanged", "SequenceRenamed"],
  );
  // Dropping the column and adding another is a drop and a create for the sequence.
  const pending = Effect.runSync(prepareMigrationDecisions(before, renamed));
  const dropped = Effect.runSync(
    resolveMigrationDecisions(before, renamed, {
      ...pending,
      decisions: pending.decisions.map((item) => ({ ...item, resolution: { action: "drop" } })),
    }),
  ).diff;
  assert.deepEqual(
    dropped.changes.map((change) => change._tag),
    ["TableChanged", "SequenceRemoved", "SequenceAdded"],
  );
});

test("owned sequences of a table that moves schema pair as renames", () => {
  const inSchema = (schema: string, name: string): DatabaseTable => ({
    ...table(name),
    identity: { name, schema },
  });
  const ownedBy = (schema: string, name: string, table: string): DatabaseSequence =>
    sequence(name, { owner: { column: "id", table: { name: table, schema } }, schema });
  const before = model([ownedBy("a", "t_id_seq", "t")], inSchema("a", "t"));
  // (a) same name, another schema.
  const moved = model([ownedBy("b", "t_id_seq", "t")], inSchema("b", "t"));
  assert.deepEqual(
    renameAll(before, moved).changes.map((change) => change._tag),
    ["TableRenamed", "SequenceRenamed"],
  );
  // (b) a name change too.
  const renamed = model([ownedBy("b", "u_id_seq", "u")], inSchema("b", "u"));
  assert.deepEqual(
    renameAll(before, renamed).changes.map((change) => change._tag),
    ["TableRenamed", "SequenceRenamed"],
  );
  // (c) an unowned sequence that changes schema stays a removal and an addition.
  const unownedBefore = model([sequence("s", { schema: "a" })], inSchema("a", "t"));
  const unownedAfter = model([sequence("s", { schema: "b" })], inSchema("b", "t"));
  assert.deepEqual(
    renameAll(unownedBefore, unownedAfter).changes.map((change) => change._tag),
    ["TableRenamed", "SequenceRemoved", "SequenceAdded"],
  );
});

test("a down migration reverses sequence procedures", () => {
  const a = sequence("a", { owner: owner("t") });
  const b = sequence("b", { owner: owner("t") });
  const t = table("t");
  const up = planDatabaseMigration(diff(model([a], t), model([b], t)));
  assert.deepEqual(planDownMigration(up), {
    down: { recreated: [] },
    procedures: [{ _tag: "RenameSequence", after: a, before: b }],
  });
  const create = planDatabaseMigration(diff(model([], t), model([a], t)));
  assert.deepEqual(planDownMigration(create), {
    down: { recreated: [] },
    procedures: [{ _tag: "DropSequence", sequence: a }],
  });
});
