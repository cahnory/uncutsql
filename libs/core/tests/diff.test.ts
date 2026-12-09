import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { diffTriggers } from "../src/diff.ts";
import {
  decodeDatabaseSchema,
  diffDatabases,
  planDatabaseMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
  SchemaDiffError,
  tableKey,
  triggerKey,
  validateDatabase,
} from "../src/index.ts";
import type {
  DatabaseColumn,
  DatabaseSchema,
  DatabaseTable,
  DatabaseTrigger,
} from "../src/index.ts";

const column = (key: string, dataType = "integer"): DatabaseColumn => ({
  constraints: [],
  dataType,
  key,
  name: key,
});
const table = (
  name: string,
  columns: readonly DatabaseColumn[] = [column("id")],
): DatabaseTable => ({
  columns,
  constraints: [],
  identity: { catalog: "app", name, schema: "public" },
  name,
  options: {},
});
const database = (...tables: DatabaseTable[]): DatabaseSchema => ({ tables });
const diff = (before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.runSync(diffDatabases(before, after));

test("core compares normalized models without a SQL parser or dialect dependency", () => {
  const before = database(table("users"));
  const after = database(table("users", [column("id"), column("email", "varchar")]));
  const result = diff(before, after);
  const change = result.changes[0]!;
  assert.equal(change._tag, "TableChanged");
  if (change._tag === "TableChanged") {
    assert.deepEqual(change.changes, [
      { _tag: "ColumnAdded", column: column("email", "varchar"), position: 1 },
    ]);
  }
  const procedures = planDatabaseMigration(result).procedures;
  assert.equal(procedures[0]!._tag, "AlterTable");
  if (procedures[0]!._tag === "AlterTable") {
    assert.deepEqual(procedures[0]!.after, after.tables[0]);
  }
});

test("identity normalization belongs to adapters, including case and catalog/schema placement", () => {
  assert.deepEqual(
    diff(database(table("Foo")), database(table("foo"))).changes.map((item) => item._tag),
    ["TableRemoved", "TableAdded"],
  );
  const original = table("users");
  const differentCatalog = {
    ...original,
    identity: { catalog: "other", name: "users", schema: "public" },
  };
  const differentSchema = {
    ...original,
    identity: { catalog: "app", name: "users", schema: "private" },
  };
  assert.equal(diff(database(original), database(differentCatalog)).changes.length, 2);
  assert.equal(diff(database(original), database(differentSchema)).changes.length, 2);
  const providedKey = { ...column("id"), name: "ID" };
  assert.deepEqual(diff(database(table("t")), database(table("t", [providedKey]))), {
    changes: [],
  });
});

test("structured types, constraints and dialect extensions compare by value rather than object order", () => {
  const before: DatabaseTable = {
    ...table("t"),
    columns: [{ ...column("id"), dataType: { name: "decimal", parameters: [10, 2] } }],
    constraints: [
      { kind: "Unique", properties: { columns: ["id"], name: "key", "vendor:deferrable": true } },
    ],
    options: { "vendor:partition": { columns: ["id"], method: "hash" } },
  };
  const equivalent: DatabaseTable = {
    ...before,
    columns: [{ ...column("id"), dataType: { name: "decimal", parameters: [10, 2] } }],
    constraints: [
      { kind: "Unique", properties: { columns: ["id"], name: "key", "vendor:deferrable": true } },
    ],
  };
  assert.deepEqual(diff(database(before), database(equivalent)), { changes: [] });
  const changed = {
    ...before,
    options: { "vendor:partition": { columns: ["id"], method: "range" } },
  };
  const result = diff(database(before), database(changed)).changes[0]!;
  assert.equal(result._tag, "TableChanged");
  if (result._tag === "TableChanged") {
    assert.equal(result.changes[0]!._tag, "TableOptionsChanged");
  }
});

test("index options compare by value, with an absent map equal to an empty one", () => {
  const index = { key: "i", name: "i", terms: [{ column: "id" }], unique: false, where: null };
  const withIndex = (options?: { readonly [key: string]: string }): DatabaseTable => ({
    ...table("t"),
    indexes: [options === undefined ? index : { ...index, options }],
  });
  assert.deepEqual(diff(database(withIndex()), database(withIndex({}))), { changes: [] });
  assert.deepEqual(diff(database(withIndex({})), database(withIndex())), { changes: [] });
  for (const [before, after] of [
    [withIndex(), withIndex({ "vendor:method": "m" })],
    [withIndex({ "vendor:method": "m" }), withIndex({ "vendor:method": "n" })],
    [withIndex({ "vendor:method": "m" }), withIndex({})],
  ] as const) {
    const result = diff(database(before), database(after)).changes[0]!;
    assert.equal(result._tag, "TableChanged");
    if (result._tag === "TableChanged") {
      assert.deepEqual(result.changes, [
        { _tag: "IndexChanged", after: after.indexes![0], before: before.indexes![0] },
      ]);
    }
  }
});

test("an existing SQLite model JSON without index options decodes and diffs unchanged", () => {
  // `toDatabaseSchema` output of the SQLite dialect before ADR 0020, kept verbatim.
  const json =
    '{"tables":[{"identity":{"catalog":"main","name":"users"},"name":"users","indexes":[{"key":"users_email","name":"users_email","terms":[{"expression":{"kind":"ColumnReference","parts":["email"]}}],"unique":true,"where":{"kind":"BinaryExpression","left":{"kind":"ColumnReference","parts":["email"]},"operator":"!=","right":{"kind":"NumericLiteral","value":"1"}}}],"columns":[{"constraints":[{"kind":"PrimaryKey","properties":{}}],"dataType":"INTEGER","key":"id","name":"id"},{"constraints":[{"kind":"NotNull","properties":{}}],"dataType":"TEXT","key":"email","name":"email"}],"constraints":[],"options":{"sqlite:STRICT":true}}]}';
  const model = Effect.runSync(decodeDatabaseSchema(JSON.parse(json)));
  assert.equal(JSON.stringify(model), json);
  assert.ok(model.tables[0]!.indexes!.every((index) => !Object.hasOwn(index, "options")));
  assert.deepEqual(diff(model, JSON.parse(json)), { changes: [] });
  const changed = diff(model, { tables: [{ ...model.tables[0]!, indexes: [] }] });
  assert.equal(changed.changes[0]!._tag, "TableChanged");
});

test("core detects column fields, ordering and ordered constraints", () => {
  const before = {
    ...table("t", [column("a"), column("b")]),
    constraints: [
      { kind: "Check", properties: { expression: "one" } },
      { kind: "Check", properties: { expression: "two" } },
    ],
  };
  const after = {
    ...table("t", [column("b", "text"), column("a")]),
    constraints: [...before.constraints].reverse(),
  };
  const result = diff(database(before), database(after)).changes[0]!;
  assert.equal(result._tag, "TableChanged");
  if (result._tag === "TableChanged") {
    assert.deepEqual(
      result.changes.map((item) => item._tag),
      ["ColumnChanged", "ColumnOrderChanged", "TableConstraintsChanged"],
    );
  }
});

test("core validates duplicate identities on both sides without assuming vendor name rules", () => {
  const duplicate = table("t", [column("id"), column("id")]);
  const result = Effect.runSync(
    Effect.result(diffDatabases(database(duplicate), database(table("t"), table("t")))),
  );
  assert.ok(Result.isFailure(result));
  assert.ok(result.failure instanceof SchemaDiffError);
  assert.deepEqual(
    result.failure.diagnostics.map((item) => [item.side, item.code]),
    [
      ["before", "DuplicateColumn"],
      ["after", "DuplicateTable"],
    ],
  );
});

test("logical procedures describe intent without imposing dialect execution strategy", () => {
  const result = planDatabaseMigration(diff(database(table("old")), database(table("new"))));
  assert.deepEqual(
    result.procedures.map((item) => item._tag),
    ["DropTable", "CreateTable"],
  );
  assert.deepEqual(planDatabaseMigration(diff(database(), database())), { procedures: [] });
  assert.equal(JSON.stringify(result).includes("RebuildTable"), false);
});

test("view changes survive JSON restoration and lower to logical procedures", () => {
  const view = { identity: { name: "v" }, name: "v", query: { select: 1 } };
  const first = { tables: [], views: [view] };
  const second = { tables: [], views: [{ ...view, columns: ["n"] }] };
  for (const [before, after, tag] of [
    [database(), first, "CreateView"],
    [first, second, "ReplaceView"],
    [second, database(), "DropView"],
  ] as const) {
    const restored = Effect.runSync(decodeDatabaseSchema(JSON.parse(JSON.stringify(after))));
    assert.equal(planDatabaseMigration(diff(before, restored)).procedures[0]?._tag, tag);
  }
  assert.throws(
    () => Effect.runSync(decodeDatabaseSchema({ tables: [], views: [{ ...view, columns: [1] }] })),
    /columns/,
  );
  assert.throws(() => diff(database(), { tables: [], views: [view, view] }), /Duplicate view/);
});

test("trigger snapshots compare target identity and ordered actions", () => {
  const trigger = {
    definition: { actions: ["first", "second"] },
    identity: { name: "audit" },
    name: "audit",
    target: { name: "users" },
  };
  const tables = ["users", "posts"].map((name) => ({ ...table(name), identity: { name } }));
  const empty = { tables };
  const schema = { tables, triggers: [trigger] };
  assert.deepEqual(
    Effect.runSync(decodeDatabaseSchema(JSON.parse(JSON.stringify(schema)))),
    schema,
  );
  assert.deepEqual(planDatabaseMigration(diff(empty, schema)).procedures, [
    { _tag: "CreateTrigger", trigger },
  ]);
  assert.deepEqual(planDatabaseMigration(diff(schema, empty)).procedures, [
    { _tag: "DropTrigger", trigger },
  ]);
  for (const after of [
    { ...trigger, target: { name: "posts" } },
    { ...trigger, definition: { actions: ["second", "first"] } },
  ]) {
    assert.deepEqual(
      planDatabaseMigration(diff(schema, { tables, triggers: [after] })).procedures,
      [{ _tag: "ReplaceTrigger", after, before: trigger }],
    );
  }
  assert.deepEqual(diff(schema, schema).changes, []);
  assert.throws(
    () => diff(empty, { tables, triggers: [trigger, trigger] }),
    /Duplicate trigger \[null,null,"audit"\]/,
  );
  assert.throws(
    () =>
      Effect.runSync(decodeDatabaseSchema({ ...schema, triggers: [{ ...trigger, target: {} }] })),
    /target.name/,
  );
});

const scoped = (target: DatabaseTable, definition = "d"): DatabaseTrigger => ({
  definition,
  identity: { name: "touch", schema: "public" },
  name: "touch",
  scope: "target",
  target: target.identity,
});
const codes = (model: DatabaseSchema) => validateDatabase(model, "after").map((item) => item.code);

test("target-scoped trigger names are unique per target", () => {
  const users = table("users");
  const posts = table("posts");
  const tables = [users, posts];
  assert.notEqual(triggerKey(scoped(users)), triggerKey(scoped(posts)));
  assert.deepEqual(codes({ tables, triggers: [scoped(users), scoped(posts)] }), []);
  assert.deepEqual(codes({ tables, triggers: [scoped(users), scoped(users, "e")] }), [
    "DuplicateTrigger",
  ]);
  assert.deepEqual(
    diff({ tables, triggers: [scoped(users)] }, { tables, triggers: [scoped(posts)] }).changes.map(
      (item) => item._tag,
    ),
    ["TriggerRemoved", "TriggerAdded"],
  );
});

test("a trigger target must be a managed table or view", () => {
  const users = table("users");
  const view = { identity: { name: "v" }, name: "v", query: "q" };
  const onView = { ...scoped(users), target: view.identity };
  assert.deepEqual(codes({ tables: [], triggers: [onView], views: [view] }), []);
  assert.deepEqual(codes({ tables: [], triggers: [scoped(users)] }), ["UnknownTriggerTarget"]);
  const external = { ...users, identity: { name: "users", schema: "auth" } };
  const audit = { ...scoped(external), identity: { name: "audit", schema: "auth" }, name: "audit" };
  const diagnostics = validateDatabase(
    { externals: { tables: [external] }, tables: [], triggers: [audit] },
    "after",
  );
  assert.deepEqual(
    diagnostics.map((item) => [item.code, item.message]),
    [
      [
        "ExternalTriggerTarget",
        "Trigger audit on auth.users cannot be created: auth.users is external, and a trigger on it would alter an object outside the managed scope",
      ],
    ],
  );
});

test("triggers follow a table rename decided in the migration", () => {
  const users = table("users");
  const members = table("members");
  const make = (target: DatabaseTable, definition: string, isScoped: boolean): DatabaseSchema => {
    const { scope, ...unscoped } = scoped(target, definition);
    return { tables: [target], triggers: [isScoped ? { ...unscoped, scope: scope! } : unscoped] };
  };
  for (const isScoped of [true, false]) {
    const resolve = (definition: string) => {
      const before = make(users, "d", isScoped);
      const after = make(members, definition, isScoped);
      const pending = Effect.runSync(prepareMigrationDecisions(before, after));
      const decisions = pending.decisions.map((item) => ({
        ...item,
        resolution: { action: "rename", target: "members" },
      }));
      return Effect.runSync(
        resolveMigrationDecisions(before, after, { ...pending, decisions }),
      ).diff.changes.map((item) => item._tag);
    };
    assert.deepEqual(resolve("d"), ["TableRenamed"]);
    assert.deepEqual(resolve("e"), ["TableRenamed", "TriggerChanged"]);
  }
});

test("a trigger following a rename displaces one of a dropped view that had the new name", () => {
  const users = table("users");
  const members = table("members");
  const view = { identity: members.identity, name: "members", query: "q" };
  const renames = {
    columns: new Map(),
    tables: new Map([[tableKey(users.identity), members.identity]]),
  };
  assert.deepEqual(
    diffTriggers(
      { tables: [users], triggers: [scoped(members), scoped(users)], views: [view] },
      { tables: [members], triggers: [scoped(members)] },
      renames,
    ),
    [{ _tag: "TriggerRemoved", trigger: scoped(members) }],
  );
});

test("view options compare by value, with an absent map equal to an empty one", () => {
  const view = { identity: { name: "v" }, name: "v", query: { select: 1 } };
  const withView = (options?: { readonly [key: string]: boolean }): DatabaseSchema => ({
    tables: [],
    views: [options === undefined ? view : { ...view, options }],
  });
  assert.deepEqual(diff(withView(), withView({})), { changes: [] });
  assert.deepEqual(diff(withView({}), withView()), { changes: [] });
  for (const [before, after] of [
    [withView(), withView({ "vendor:materialized": true })],
    [withView({ "vendor:materialized": true }), withView({})],
  ] as const) {
    assert.deepEqual(diff(before, after).changes, [
      { _tag: "ViewChanged", after: after.views![0], before: before.views![0] },
    ]);
  }
});
