import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect, Result } from "effect";

import {
  decodeDatabaseSchema,
  diffDatabases,
  planDatabaseMigration,
  validateDatabase,
} from "@uncutsql/core";

import {
  encodeMigration,
  fromDatabaseSchema,
  lowerMigration,
  schema,
  toDatabaseSchema,
} from "../src/index.ts";

const convert = (sql: string) =>
  Effect.runSync(Effect.flatMap(schema.decode(sql), toDatabaseSchema));

test("SQLite adapter resolves identity and options before handing the model to core", () => {
  const database = convert(
    "CREATE TEMP TABLE T (ID INTEGER PRIMARY KEY, x TEXT DEFAULT (abs(-1))) STRICT",
  );
  const table = database.tables[0]!;
  assert.deepEqual(table.identity, { catalog: "temp", name: "t" });
  assert.deepEqual(table.options, { "sqlite:STRICT": true });
  assert.equal(table.columns[0]!.key, "id");
  assert.equal(table.columns[0]!.name, "ID");
  assert.equal(table.columns[1]!.constraints[0]!.kind, "Default");
  assert.equal(JSON.stringify(database).includes('"_tag"'), false);
  assert.deepEqual(JSON.parse(JSON.stringify(database)), database);
});

test("SQLite models can use the standalone core diff and logical procedure planner", () => {
  const before = convert("CREATE TABLE t (a INTEGER)");
  const after = convert("CREATE TABLE t (a TEXT, b)");
  const diff = Effect.runSync(diffDatabases(before, after));
  const procedures = planDatabaseMigration(diff).procedures;
  assert.equal(procedures[0]!._tag, "AlterTable");
  if (procedures[0]!._tag === "AlterTable") {
    assert.deepEqual(
      procedures[0]!.changes.map((item) => item._tag),
      ["ColumnChanged", "ColumnAdded"],
    );
  }
});

test("serialized shared models round-trip through the SQLite adapter", () => {
  const model = convert(`CREATE TEMP TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT,
    a TEXT DEFAULT (lower('ABC')), b INTEGER AS (length(a)) STORED, UNIQUE(a)) STRICT`);
  const restored = JSON.parse(JSON.stringify(model));
  const ast = Effect.runSync(fromDatabaseSchema(restored));
  assert.deepEqual(Effect.runSync(toDatabaseSchema(ast)), model);
});

test("SQLite renders and executes a migration using only JSON-restored shared models", () => {
  const beforeSql = "CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)";
  const before = JSON.parse(JSON.stringify(convert(beforeSql)));
  const after = JSON.parse(
    JSON.stringify(convert("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT UNIQUE)")),
  );
  const diff = Effect.runSync(diffDatabases(before, after));
  const plan = Effect.runSync(lowerMigration(planDatabaseMigration(diff), before, after));
  const sql = Effect.runSync(encodeMigration(plan));
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(beforeSql);
    database.exec("INSERT INTO t VALUES (7, 'retained')");
    database.exec(sql);
    assert.deepEqual({ ...database.prepare("SELECT * FROM t").get() }, { id: 7, name: "retained" });
    assert.throws(() => database.exec("INSERT INTO t VALUES (8, 'retained')"), /UNIQUE/);
  } finally {
    database.close();
  }
});

test("SQLite refuses unsupported model extensions instead of dropping their semantics", () => {
  const model = convert("CREATE TABLE t (id)");
  for (const table of [
    { ...model.tables[0]!, options: { "other:partition": "hash" } },
    { ...model.tables[0]!, identity: { catalog: "app", name: "t", schema: "public" } },
    {
      ...model.tables[0]!,
      columns: [{ ...model.tables[0]!.columns[0]!, dataType: { name: "domain" } }],
    },
    { ...model.tables[0]!, constraints: [{ kind: "Unsupported", properties: {} }] },
  ]) {
    assert.ok(
      Result.isFailure(Effect.runSync(Effect.result(fromDatabaseSchema({ tables: [table] })))),
    );
  }
});

test("JSON-restored SQLite models without namespaces decode, validate and diff unchanged", () => {
  const model = convert(
    "CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT); CREATE INDEX t_name ON t (name); " +
      "CREATE VIEW v AS SELECT id FROM t; " +
      "CREATE TRIGGER g AFTER INSERT ON t BEGIN SELECT 1; END",
  );
  assert.equal(Object.hasOwn(model, "namespaces"), false);
  const restored = Effect.runSync(decodeDatabaseSchema(JSON.parse(JSON.stringify(model))));
  assert.deepEqual(restored, model);
  assert.deepEqual(validateDatabase(restored, "after"), []);
  assert.deepEqual(Effect.runSync(diffDatabases(model, restored)).changes, []);
});

test("SQLite rejects namespace models and namespace procedures with typed errors", () => {
  const model = convert("CREATE TABLE t (id)");
  const namespace = { identity: { name: "app" }, name: "app", options: {} };
  const encoded = Effect.runSync(
    Effect.result(fromDatabaseSchema({ ...model, namespaces: [namespace] })),
  );
  assert.ok(Result.isFailure(encoded));
  assert.equal(encoded.failure._tag, "EncodeError");
  assert.ok(
    Result.isSuccess(
      Effect.runSync(Effect.result(fromDatabaseSchema({ ...model, namespaces: [] }))),
    ),
  );
  const lowered = Effect.runSync(
    Effect.result(lowerMigration({ procedures: [] }, model, { ...model, namespaces: [namespace] })),
  );
  assert.ok(Result.isFailure(lowered));
  assert.equal(lowered.failure._tag, "EncodeError");
  for (const procedure of [
    { _tag: "CreateNamespace" as const, namespace },
    { _tag: "DropNamespace" as const, namespace },
    { _tag: "AlterNamespace" as const, after: namespace, before: namespace },
  ]) {
    const result = Effect.runSync(
      Effect.result(lowerMigration({ procedures: [procedure] }, model, model)),
    );
    assert.ok(Result.isFailure(result));
    assert.equal(result.failure._tag, "MigrationPlanError");
    if (result.failure._tag === "MigrationPlanError") {
      assert.equal(result.failure.diagnostics[0]!.code, "UnsupportedNamespace");
    }
  }
});

test("SQLite refuses models and procedures that hold types, domains or collations", () => {
  const model = convert("CREATE TABLE t (id)");
  const base = { definition: {}, identity: { name: "x", schema: "public" }, name: "x" };
  const type = { ...base, kind: "composite" as const };
  for (const extra of [{ types: [type] }, { domains: [base] }, { collations: [base] }]) {
    const encoded = Effect.runSync(Effect.result(fromDatabaseSchema({ ...model, ...extra })));
    assert.ok(Result.isFailure(encoded));
    assert.equal(encoded.failure._tag, "EncodeError");
  }
  for (const empty of [{ types: [] }, { domains: [] }, { collations: [] }]) {
    assert.ok(
      Result.isSuccess(Effect.runSync(Effect.result(fromDatabaseSchema({ ...model, ...empty })))),
    );
  }
  for (const procedure of [
    { _tag: "CreateType" as const, type },
    { _tag: "RenameType" as const, after: type, before: type },
    { _tag: "DropDomain" as const, domain: base },
    { _tag: "AlterCollation" as const, after: base, before: base },
  ]) {
    const result = Effect.runSync(
      Effect.result(lowerMigration({ procedures: [procedure] }, model, model)),
    );
    assert.ok(Result.isFailure(result));
    assert.equal(result.failure._tag, "MigrationPlanError");
    if (result.failure._tag === "MigrationPlanError") {
      assert.equal(result.failure.diagnostics[0]!.code, "UnsupportedTypeObject");
    }
  }
});

test("SQLite lowering rejects procedures absent from the supplied model context", () => {
  const model = convert("CREATE TABLE t (id)");
  const procedures = { procedures: [{ _tag: "DropTable" as const, table: model.tables[0]! }] };
  const result = Effect.runSync(
    Effect.result(lowerMigration(procedures, { tables: [] }, { tables: [] })),
  );
  assert.ok(Result.isFailure(result));
  assert.match(result.failure.message, /absent from its database context/);
});

test("SQLite refuses external roles, databases, tablespaces and cluster state", () => {
  const model = convert("CREATE TABLE t (id)");
  for (const [extra, what] of [
    [{ externals: { roles: [{ name: "r" }] } }, "external roles"],
    [{ externals: { databases: [{ name: "d" }] } }, "external databases"],
    [{ externals: { tablespaces: [{ name: "t" }] } }, "external tablespaces"],
    [
      { environment: { changes: [{ action: "create", kind: "role", name: "r" }] } },
      "cluster state",
    ],
  ] as const) {
    const result = Effect.runSync(Effect.result(fromDatabaseSchema({ ...model, ...extra })));
    assert.ok(Result.isFailure(result));
    assert.equal(result.failure._tag, "EncodeError");
    assert.equal(result.failure.message, `Database model declares ${what} unsupported by SQLite`);
  }
  assert.ok(
    Result.isSuccess(
      Effect.runSync(
        Effect.result(fromDatabaseSchema({ ...model, environment: {}, externals: { roles: [] } })),
      ),
    ),
  );
});
