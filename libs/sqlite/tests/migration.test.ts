import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect, Result } from "effect";

import {
  mergeMigrationDecisions,
  planDatabaseMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
} from "@uncutsql/core";

import {
  dialect,
  encodeMigration,
  MigrationPlanError,
  schema,
  sqliteLowering,
} from "../src/index.ts";
import type { MigrationPlan } from "../src/index.ts";
import { diffSchemas, planMigration } from "./workflow.ts";

const parse = (sql: string) => Effect.runSync(schema.decode(sql));
const plan = (before: string, after: string) =>
  Effect.runSync(planMigration(parse(before), parse(after)));
const sql = (before: string, after: string) => Effect.runSync(encodeMigration(plan(before, after)));
const currentSchema = (database: DatabaseSync) =>
  parse(
    database
      .prepare(
        "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all()
      .map((row) => row.sql)
      .join(";\n"),
  );

test("a retyped rename checks and casts its mapped source column", () => {
  const migration = Effect.runSync(
    Effect.gen(function* () {
      const before = yield* dialect.toDatabaseSchema(parse("CREATE TABLE t (old TEXT) STRICT"));
      const after = yield* dialect.toDatabaseSchema(parse("CREATE TABLE t (new INTEGER) STRICT"));
      const pending = yield* prepareMigrationDecisions(before, after, dialect.typeChange);
      const renamed = pending.decisions.map((decision) => ({
        ...decision,
        resolution: { action: "rename", target: "new" },
      }));
      const review = yield* mergeMigrationDecisions(
        pending,
        { ...pending, decisions: renamed },
        dialect.typeChange,
      );
      const decisions = review.decisions.map((decision) => ({
        ...decision,
        resolution:
          "kind" in decision && decision.kind === "type_change_failure"
            ? { action: "accept_failure" }
            : "kind" in decision && decision.kind === "type_change_loss"
              ? { action: "guard" }
              : decision.resolution,
      }));
      const { diff } = yield* resolveMigrationDecisions(
        before,
        after,
        { ...pending, decisions },
        dialect.typeChange,
      );
      return yield* dialect.encodeMigration(
        yield* dialect.lowerMigration(planDatabaseMigration(diff), before, after),
      );
    }),
  );
  assert.match(
    migration,
    /CONSTRAINT "type_change_failure: main\.t\.new has values that cannot convert to INTEGER" CHECK \(violations = 0\)/,
  );
  assert.match(
    migration,
    /INSERT OR ROLLBACK INTO "temp"\."__uncutsql_type_change_guard" SELECT count\(\*\) FROM "main"\."t" WHERE NOT \(CASE typeof\("old"\) WHEN 'text'/,
  );
  assert.doesNotMatch(migration, /WHEN 'blob'/);
  assert.match(
    migration,
    /DROP TABLE "temp"\."__uncutsql_type_change_guard";\s*CREATE TABLE "temp"\."__uncutsql_type_change_guard_1" \(violations INTEGER CONSTRAINT "type_change_loss: main\.t\.new would lose information converting to INTEGER"/,
  );
  assert.match(migration, /WHERE CASE WHEN "old" IS NOT NULL AND/);
  assert.match(
    migration,
    /DROP TABLE "temp"\."__uncutsql_type_change_guard_1";[^]*SELECT "rowid", CAST\("old" AS INTEGER\) FROM "main"\."t";/,
  );
});

test("migration creates tables with explicit placement and removes creation guards", () => {
  const after =
    "CREATE TABLE IF NOT EXISTS child (id INTEGER PRIMARY KEY, parent_id REFERENCES parent(id)); CREATE TABLE parent (id INTEGER PRIMARY KEY)";
  const migration = sql("", after);
  assert.match(migration, /BEGIN;/);
  assert.match(migration, /CREATE TABLE "main"\."child"/);
  assert.doesNotMatch(migration, /IF NOT EXISTS/);
  const database = new DatabaseSync(":memory:");
  try {
    database.exec("PRAGMA foreign_keys=ON");
    database.exec(migration);
    database.exec("INSERT INTO parent VALUES (1); INSERT INTO child VALUES (1, 1)");
    assert.deepEqual(Effect.runSync(diffSchemas(currentSchema(database), parse(after))), {
      changes: [],
    });
    assert.deepEqual(database.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    database.close();
  }
});

test("appended columns preserve populated rows and produce the desired schema", () => {
  const before = "CREATE TABLE t (id INTEGER PRIMARY KEY, value TEXT)";
  const after =
    "CREATE TABLE t (id INTEGER PRIMARY KEY, value TEXT, note TEXT DEFAULT 'hello', count INTEGER NOT NULL DEFAULT -1, payload BLOB DEFAULT X'CAFE', optional TEXT COLLATE NOCASE)";
  const migration = sql(before, after);
  assert.match(migration, /ALTER TABLE "main"\."t" ADD COLUMN/);
  assert.doesNotMatch(migration, /DROP TABLE/);
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(before);
    database.exec("INSERT INTO t VALUES (1, 'kept'), (2, 'also kept')");
    database.exec(migration);
    const rows = database
      .prepare(
        "SELECT id, value, note, count, hex(payload) AS payload, optional FROM t ORDER BY id",
      )
      .all();
    assert.deepEqual(
      rows.map((row) => ({ ...row })),
      [
        { count: -1, id: 1, note: "hello", optional: null, payload: "CAFE", value: "kept" },
        { count: -1, id: 2, note: "hello", optional: null, payload: "CAFE", value: "also kept" },
      ],
    );
    assert.deepEqual(Effect.runSync(diffSchemas(currentSchema(database), parse(after))), {
      changes: [],
    });
  } finally {
    database.close();
  }
});

test("dropped child tables precede parents with enforced foreign keys and data", () => {
  const before =
    "CREATE TABLE parent (id PRIMARY KEY); CREATE TABLE child (id, parent_id REFERENCES parent(id) ON DELETE RESTRICT)";
  const planned = plan(before, "");
  assert.deepEqual(
    planned.operations.map((operation) =>
      operation._tag === "DropTable" ? operation.table.name : "",
    ),
    ["child", "parent"],
  );
  assert.equal(planned.warnings.length, 2);
  const migration = Effect.runSync(encodeMigration(planned));
  assert.match(migration, /WARNING: Dropping table/);
  const database = new DatabaseSync(":memory:");
  try {
    database.exec("PRAGMA foreign_keys=ON");
    database.exec(before);
    database.exec("INSERT INTO parent VALUES (1); INSERT INTO child VALUES (1, 1)");
    database.exec(migration);
    assert.deepEqual(currentSchema(database), []);
    assert.equal(database.prepare("PRAGMA foreign_keys").get()!.foreign_keys, 1);
  } finally {
    database.close();
  }
});

test("qualified migration targets avoid temp shadowing and escape identifiers", () => {
  const before = 'CREATE TABLE "a.b" (id); CREATE TEMP TABLE "a.b" (id)';
  const after =
    'CREATE TABLE "a.b" (id, "new\\name" TEXT DEFAULT \'a;b\'); CREATE TEMP TABLE "a.b" (id)';
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(before);
    database.exec(sql(before, after));
    assert.equal(database.prepare('PRAGMA main.table_info("a.b")').all().length, 2);
    assert.equal(database.prepare('PRAGMA temp.table_info("a.b")').all().length, 1);
    database.exec(sql(after, 'CREATE TEMP TABLE "a.b" (id)'));
    assert.equal(
      database.prepare("SELECT count(*) AS n FROM temp.sqlite_schema WHERE type='table'").get()!.n,
      1,
    );
  } finally {
    database.close();
  }
});

test("temporary and attached schema tables can be created explicitly", () => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec("ATTACH ':memory:' AS aux");
    database.exec(sql("", "CREATE TEMP TABLE t (id); CREATE TABLE aux.t (id)"));
    assert.equal(
      database.prepare("SELECT count(*) AS n FROM temp.sqlite_schema WHERE type='table'").get()!.n,
      1,
    );
    assert.equal(
      database.prepare("SELECT count(*) AS n FROM aux.sqlite_schema WHERE type='table'").get()!.n,
      1,
    );
  } finally {
    database.close();
  }
});

for (const [name, after] of [
  ["column editing", "CREATE TABLE t (a REAL)"],
  ["column removal", "CREATE TABLE t (b)"],
  ["column insertion", "CREATE TABLE t (b, a INTEGER)"],
  ["constraints", "CREATE TABLE t (a INTEGER, CHECK(a > 0))"],
  ["options", "CREATE TABLE t (a INTEGER) STRICT"],
]) {
  test(`migration plans a rebuild for ${name}`, () => {
    const result = Effect.runSync(
      Effect.result(planMigration(parse("CREATE TABLE t (a INTEGER)"), parse(after!))),
    );
    assert.ok(Result.isSuccess(result));
    assert.equal(result.success.operations[0]!._tag, "RebuildTable");
  });
}

for (const column of [
  "b UNIQUE",
  "b PRIMARY KEY",
  "b NOT NULL",
  "b NOT NULL DEFAULT NULL",
  "b DEFAULT CURRENT_TIMESTAMP",
  "b DEFAULT (1 + 2)",
  "b DEFAULT (abs(1))",
  "b GENERATED ALWAYS AS (a + 1) VIRTUAL",
  "b REFERENCES parent(id)",
  "b CHECK (b > 0)",
  "b DEFAULT 1 DEFAULT 2",
]) {
  test(`migration rebuilds for an appended column requiring it: ${column}`, () => {
    const result = Effect.runSync(
      Effect.result(
        planMigration(parse("CREATE TABLE t (a)"), parse(`CREATE TABLE t (a, ${column})`)),
      ),
    );
    assert.ok(Result.isSuccess(result));
    assert.equal(result.success.operations[0]!._tag, "RebuildTable");
  });
}

test("migration rejects retained references to removed parents and cyclic drops", () => {
  for (const [before, after, code] of [
    [
      "CREATE TABLE p (id PRIMARY KEY); CREATE TABLE c (x REFERENCES p(id))",
      "CREATE TABLE c (x REFERENCES p(id))",
      "RetainedForeignKey",
    ],
    [
      "CREATE TABLE a (x REFERENCES b(x)); CREATE TABLE b (x REFERENCES a(x))",
      "",
      "ForeignKeyCycle",
    ],
    ["CREATE TABLE a (x REFERENCES a(x))", "", "ForeignKeyCycle"],
  ]) {
    const result = Effect.runSync(Effect.result(planMigration(parse(before!), parse(after!))));
    assert.ok(Result.isFailure(result));
    assert.ok(result.failure instanceof MigrationPlanError);
    assert.equal(result.failure.diagnostics[0]!.code, code);
  }
});

test("an empty plan is the empty envelope, or nothing without an envelope", () => {
  assert.equal(sql("CREATE TABLE t (a)", "CREATE TABLE t (a)"), "BEGIN;\nCOMMIT;");
  const empty: MigrationPlan = { operations: [], warnings: [] };
  assert.equal(Effect.runSync(encodeMigration(empty)), "BEGIN;\nCOMMIT;");
  // A profile without an envelope.
  const bare = sqliteLowering({ envelope: "none", referencedRebuild: "closure" });
  assert.equal(Effect.runSync(bare.encodeMigration(empty)), "");
});

test("unknown operations fail encoding", () => {
  const invalid = { operations: [{ _tag: "Unknown" }], warnings: [] } as unknown as MigrationPlan;
  assert.ok(Result.isFailure(Effect.runSync(Effect.result(encodeMigration(invalid)))));
});
