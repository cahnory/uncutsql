import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect, Result } from "effect";

import {
  mergeMigrationDecisions,
  planDatabaseMigration,
  planDownMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
} from "@uncutsql/core";
import type { MigrationDecision } from "@uncutsql/core";

import {
  dialect,
  encodeMigration,
  MigrationPlanError,
  schema,
  sqliteLowering,
} from "../src/index.ts";
import type { MigrationPlan, SqliteLowering } from "../src/index.ts";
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

/**
 * The plan and script of a migration whose questions are all answered `migrate`, except those that
 * `answers` names by column (or table).
 */
const draft = (
  before: string,
  after: string,
  answers: Record<string, object> = {},
  lowering: SqliteLowering = sqliteLowering(),
) =>
  Effect.runSync(
    Effect.gen(function* () {
      const previous = yield* dialect.toDatabaseSchema(parse(before));
      const next = yield* dialect.toDatabaseSchema(parse(after));
      const pending = yield* prepareMigrationDecisions(previous, next, dialect.typeChange);
      const answered = (list: readonly MigrationDecision[]) =>
        list.map((decision) => {
          const { column, table } = decision as { column?: string; table: { name: string } };
          return {
            ...decision,
            resolution: answers[column ?? table.name] ?? { action: "migrate" },
          };
        }) as MigrationDecision[];
      // Merging adds the column questions of a renamed table.
      const review = yield* mergeMigrationDecisions(
        pending,
        { ...pending, decisions: answered(pending.decisions) },
        dialect.typeChange,
      );
      const decisions = answered(review.decisions);
      const { diff } = yield* resolveMigrationDecisions(
        previous,
        next,
        { ...pending, decisions },
        dialect.typeChange,
      );
      const migration = planDatabaseMigration(diff);
      const plan = yield* lowering.lowerMigration(migration, previous, next);
      return { migration, next, plan, previous, sql: yield* lowering.encodeMigration(plan) };
    }),
  );

/** The up draft of the change, and the down that mirrors it. */
const mirrored = (before: string, after: string, answers: Record<string, object> = {}) => {
  const up = draft(before, after, answers);
  const down = planDownMigration(up.migration, {
    after: up.next,
    before: up.previous,
    typeChange: dialect.typeChange!,
  });
  assert.ok(typeof down !== "string", String(down));
  return {
    down,
    ...Effect.runSync(
      Effect.gen(function* () {
        const plan = yield* sqliteLowering().lowerMigration(down, up.next, up.previous);
        return { plan, sql: yield* sqliteLowering().encodeMigration(plan) };
      }),
    ),
    next: up.next,
    previous: up.previous,
    up: up.sql,
  };
};
const columnsOf = (database: DatabaseSync, table: string) =>
  database
    .prepare(`SELECT name FROM pragma_table_info('${table}') ORDER BY cid`)
    .all()
    .map((row) => row["name"]);

/** The lines of a phase, without the catalog checks. */
const phase = (script: string, from: string, to: string) =>
  script
    .slice(script.indexOf(from), script.indexOf(to))
    .split("\n")
    .filter((line) => line && !line.includes("__uncutsql_migration_guard"));
const expandOf = (script: string) => phase(script, "-- Expand", "-- Fill").slice(1);
const rebuiltTables = (plan: MigrationPlan) =>
  plan.operations.flatMap((op) => (op._tag === "RebuildTable" ? [op.table.name] : []));

/** Runs `before`, `rows`, then the draft with `fill` written in its slot. */
const applied = (before: string, rows: string, script: string, fill: string) => {
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys=ON");
  database.exec(before);
  database.exec(rows);
  database.exec(script.replace("-- Contract", () => `${fill}\n-- Contract`));
  return database;
};
const rowsOf = (database: DatabaseSync, query: string) =>
  database
    .prepare(query)
    .all()
    .map((row) => ({ ...row }));

test("a draft splits a column without a temporary name", () => {
  const before = "CREATE TABLE users (id INTEGER PRIMARY KEY, full_name TEXT)";
  const after = "CREATE TABLE users (id INTEGER PRIMARY KEY, first_name TEXT, last_name TEXT)";
  const { plan, sql: script } = draft(before, after);
  assert.match(script, /BEGIN IMMEDIATE;\n-- Expand\n/);
  assert.deepEqual(expandOf(script), [
    `ALTER TABLE "main"."users" ADD COLUMN "first_name" TEXT;`,
    `ALTER TABLE "main"."users" ADD COLUMN "last_name" TEXT;`,
  ]);
  assert.deepEqual(phase(script, "-- Fill", "-- Contract"), [
    "-- Fill: write the data step here.",
    "-- main.users.full_name still holds the old values.",
  ]);
  assert.doesNotMatch(script, /__uncutsql_old_/);
  assert.deepEqual(rebuiltTables(plan), ["users"]);
  assert.match(
    script,
    /\("id", "first_name", "last_name"\) SELECT "id", "first_name", "last_name"/,
  );
  const database = applied(
    before,
    "INSERT INTO users VALUES (7, \x27Ada Lovelace\x27)",
    script,
    "UPDATE users SET first_name = substr(full_name, 1, 3), last_name = substr(full_name, 5);",
  );
  assert.deepEqual(rowsOf(database, "SELECT * FROM users"), [
    { first_name: "Ada", id: 7, last_name: "Lovelace" },
  ]);
});

for (const options of ["", " STRICT"]) {
  test(`a migrated type change stashes the old column${options}`, () => {
    const before = `CREATE TABLE t (id INTEGER PRIMARY KEY, age TEXT NOT NULL)${options}`;
    const after = `CREATE TABLE t (id INTEGER PRIMARY KEY, age INTEGER NOT NULL)${options}`;
    const { plan, sql: script } = draft(before, after);
    assert.deepEqual(expandOf(script), [
      `ALTER TABLE "main"."t" RENAME COLUMN "age" TO "__uncutsql_old_age";`,
      `ALTER TABLE "main"."t" ADD COLUMN "age" INTEGER;`,
    ]);
    assert.match(script, /-- main\.t\.__uncutsql_old_age still holds the old values\./);
    assert.doesNotMatch(script, /CAST|type_change/);
    assert.deepEqual(rebuiltTables(plan), ["t"]);
    const database = applied(
      before,
      "INSERT INTO t VALUES (1, \x2742\x27)",
      script,
      "UPDATE t SET age = CAST(__uncutsql_old_age AS INTEGER);",
    );
    assert.deepEqual(rowsOf(database, "SELECT * FROM t"), [{ age: 42, id: 1 }]);
    // An unfilled NOT NULL column aborts the contract.
    assert.throws(
      () => applied(before, "INSERT INTO t VALUES (1, \x2742\x27)", script, ""),
      /NOT NULL/,
    );
  });
}

test("a draft adds NOT NULL and generated columns relaxed", () => {
  const before = "CREATE TABLE t (a TEXT, old TEXT)";
  const after =
    "CREATE TABLE t (a TEXT, b TEXT NOT NULL, c INTEGER DEFAULT TRUE, d AS (e) VIRTUAL, e TEXT)";
  const { plan, sql: script } = draft(before, after);
  assert.deepEqual(expandOf(script), [
    `ALTER TABLE "main"."t" ADD COLUMN "b" TEXT;`,
    `ALTER TABLE "main"."t" ADD COLUMN "c" INTEGER DEFAULT TRUE;`,
    `ALTER TABLE "main"."t" ADD COLUMN "e" TEXT;`,
    `ALTER TABLE "main"."t" ADD COLUMN "d" GENERATED ALWAYS AS ("e") VIRTUAL;`,
  ]);
  assert.deepEqual(rebuiltTables(plan), ["t"]);
  const database = applied(
    before,
    "INSERT INTO t VALUES (\x27x\x27, \x27y\x27)",
    script,
    "UPDATE t SET b = old, e = a;",
  );
  assert.deepEqual(rowsOf(database, "SELECT * FROM t"), [{ a: "x", b: "y", c: 1, d: "x", e: "x" }]);
});

test("a draft creates a constrained table relaxed and rebuilds it once", () => {
  const before = "CREATE TABLE old (name TEXT)";
  const after = `
    CREATE TABLE p (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE COLLATE NOCASE CHECK (name <> \x27\x27)) STRICT;
    CREATE TABLE c (p INTEGER REFERENCES p(id), k TEXT, PRIMARY KEY (k)) WITHOUT ROWID;
    CREATE INDEX ci ON c (p)`;
  const { plan, sql: script } = draft(before, after);
  assert.deepEqual(expandOf(script), [
    `CREATE TABLE "main"."p" ("id" INTEGER, "name" TEXT COLLATE "NOCASE") STRICT;`,
    `CREATE TABLE "main"."c" ("p" INTEGER, "k" TEXT, PRIMARY KEY ("k")) WITHOUT ROWID;`,
  ]);
  assert.match(script, /-- table main\.old still holds the old values\./);
  assert.deepEqual(rebuiltTables(plan).toSorted(), ["c", "p"]);
  assert.ok(script.indexOf(`CREATE INDEX`) > script.indexOf(`RENAME TO "c"`));
  const database = applied(
    before,
    "INSERT INTO old VALUES (\x27a\x27)",
    script,
    "INSERT INTO p (id, name) SELECT 5, name FROM old; INSERT INTO c VALUES (5, \x27k\x27);",
  );
  assert.deepEqual(rowsOf(database, "SELECT * FROM p"), [{ id: 5, name: "a" }]);
  assert.deepEqual(rowsOf(database, "SELECT * FROM c"), [{ k: "k", p: 5 }]);
});

test("a draft does not rebuild a new table without constraints", () => {
  const { plan, sql: script } = draft(
    "CREATE TABLE old (a)",
    "CREATE TABLE fresh (a TEXT DEFAULT CURRENT_TIMESTAMP, b INTEGER) STRICT",
  );
  assert.equal(expandOf(script).length, 1);
  assert.deepEqual(rebuiltTables(plan), []);
  assert.doesNotMatch(script, /foreign_keys/);
  applied("CREATE TABLE old (a)", "", script, "INSERT INTO fresh (b) SELECT a FROM old;");
});

test("a draft renames kept tables and columns in expand", () => {
  const before = `
    CREATE TABLE a (id INTEGER PRIMARY KEY, kept TEXT, gone TEXT, empty TEXT);
    CREATE INDEX a_kept ON a (kept);
    CREATE TRIGGER a_touch AFTER UPDATE ON a BEGIN SELECT new.kept; END;
    CREATE TABLE other (x TEXT)`;
  const after = `
    CREATE TABLE b (id INTEGER PRIMARY KEY, name TEXT, carried TEXT);
    CREATE INDEX a_kept ON b (name);
    CREATE TRIGGER a_touch AFTER UPDATE ON b BEGIN SELECT new.name; END;
    CREATE TABLE other (y TEXT)`;
  const answers = {
    a: { action: "rename", target: "b" },
    empty: { action: "drop_if_empty" },
    kept: { action: "rename", target: "name" },
    x: { action: "rename", target: "y" },
  };
  const { plan, sql: script } = draft(before, after, answers);
  assert.deepEqual(expandOf(script), [
    `ALTER TABLE "main"."a" RENAME TO "b";`,
    `ALTER TABLE "main"."other" RENAME COLUMN "x" TO "y";`,
    `ALTER TABLE "main"."b" RENAME COLUMN "kept" TO "name";`,
    `ALTER TABLE "main"."b" ADD COLUMN "carried" TEXT;`,
  ]);
  assert.deepEqual(rebuiltTables(plan), ["b"]);
  assert.ok(script.indexOf("drop_if_empty") > script.indexOf("-- Contract"));
  const database = applied(
    before,
    "INSERT INTO a VALUES (1, \x27n\x27, \x27g\x27, NULL)",
    script,
    "UPDATE b SET carried = gone;",
  );
  assert.deepEqual(rowsOf(database, "SELECT * FROM b"), [{ carried: "g", id: 1, name: "n" }]);
});

test("a draft places a new view in expand only when nothing it reads is rebuilt", () => {
  const before = "CREATE TABLE t (a TEXT, b TEXT); CREATE TABLE u (x)";
  const after = `CREATE TABLE t (a TEXT); CREATE TABLE u (x);
    CREATE VIEW early AS SELECT x FROM u;
    CREATE VIEW late AS SELECT a FROM t;
    CREATE VIEW later AS SELECT a FROM late`;
  const { sql: script } = draft(before, after);
  assert.deepEqual(expandOf(script), [`CREATE VIEW "main"."early" AS SELECT "x" FROM "u";`]);
  applied(before, "", script, "");
});

test("a migrated table whose name a view takes gets a temporary name", () => {
  const before = "CREATE TABLE t (a); CREATE TABLE u (a)";
  const after = "CREATE TABLE u (a); CREATE VIEW t AS SELECT a FROM u";
  const { sql: script } = draft(before, after);
  assert.deepEqual(expandOf(script), [
    `ALTER TABLE "main"."t" RENAME TO "__uncutsql_old_t";`,
    `CREATE VIEW "main"."t" AS SELECT "a" FROM "u";`,
  ]);
  assert.match(script, /-- table main\.__uncutsql_old_t still holds the old values\./);
  const database = applied(
    before,
    "INSERT INTO t VALUES (1)",
    script,
    "INSERT INTO u SELECT a FROM __uncutsql_old_t;",
  );
  assert.deepEqual(rowsOf(database, "SELECT * FROM t"), [{ a: 1 }]);
});

test("a closure draft keeps foreign keys on", () => {
  const before =
    "CREATE TABLE p (id INTEGER PRIMARY KEY, v TEXT); CREATE TABLE c (p REFERENCES p(id))";
  const after = `CREATE TABLE p (id INTEGER PRIMARY KEY, w TEXT);
    CREATE TABLE c (p REFERENCES p(id));
    CREATE TABLE n (p NOT NULL REFERENCES p(id))`;
  const { plan, sql: script } = draft(
    before,
    after,
    {},
    sqliteLowering({ referencedRebuild: "closure" }),
  );
  assert.deepEqual(rebuiltTables(plan).toSorted(), ["c", "n", "p"]);
  const database = applied(
    before,
    "INSERT INTO p VALUES (1, \x27v\x27); INSERT INTO c VALUES (1)",
    script,
    "UPDATE p SET w = v; INSERT INTO n SELECT p FROM c;",
  );
  assert.deepEqual(rowsOf(database, "SELECT * FROM n"), [{ p: 1 }]);
});

test("the down of a removed column re-creates it relaxed, in the parent's order", () => {
  const before = "CREATE TABLE users (id INTEGER PRIMARY KEY, full_name TEXT NOT NULL, email TEXT)";
  const after = "CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, name TEXT)";
  const { plan, sql: script, up } = mirrored(before, after);
  assert.deepEqual(expandOf(script), [`ALTER TABLE "main"."users" ADD COLUMN "full_name" TEXT;`]);
  assert.deepEqual(phase(script, "-- Fill", "-- Contract"), [
    "-- Fill: write the data step here.",
    "-- main.users.full_name is re-created empty.",
  ]);
  // The guard on what up added stays, in contract.
  assert.match(script, /-- Contract\n[^]*drop_if_empty/);
  assert.deepEqual(rebuiltTables(plan), ["users"]);
  const database = applied(
    before,
    "INSERT INTO users VALUES (1, \x27Ada\x27, \x27a@b\x27)",
    up,
    "UPDATE users SET name = full_name;",
  );
  database.exec(
    script.replace("-- Contract", "UPDATE users SET full_name = name, name = NULL;\n-- Contract"),
  );
  assert.deepEqual(columnsOf(database, "users"), ["id", "full_name", "email"]);
  assert.deepEqual(rowsOf(database, "SELECT * FROM users"), [
    { email: "a@b", full_name: "Ada", id: 1 },
  ]);
});

test("the down of a removed table re-creates it relaxed and rebuilds it once", () => {
  const before = `CREATE TABLE orders (id INTEGER PRIMARY KEY, total INTEGER NOT NULL CHECK (total > 0));
    CREATE INDEX orders_total ON orders (total);
    CREATE TABLE t (a)`;
  const { plan, sql: script, up } = mirrored(before, "CREATE TABLE t (a)");
  assert.deepEqual(expandOf(script), [
    `CREATE TABLE "main"."orders" ("id" INTEGER, "total" INTEGER);`,
  ]);
  assert.match(script, /^-- table main\.orders is re-created empty\.$/m);
  assert.match(script, /-- Contract\n[^]*CREATE INDEX/);
  assert.deepEqual(rebuiltTables(plan), ["orders"]);
  const database = applied(
    before,
    "INSERT INTO orders VALUES (3, 5)",
    up,
    "INSERT INTO t SELECT total FROM orders;",
  );
  database.exec(
    script.replace("-- Contract", "INSERT INTO orders SELECT 3, a FROM t;\n-- Contract"),
  );
  assert.deepEqual(rowsOf(database, "SELECT * FROM orders"), [{ id: 3, total: 5 }]);
});

test("the down of a migrated type change stashes the new column", () => {
  const table = (type: string) =>
    `CREATE TABLE t (id INTEGER PRIMARY KEY, age ${type} NOT NULL, z TEXT) STRICT`;
  const { plan, sql: script, up } = mirrored(table("TEXT"), table("INTEGER"));
  assert.deepEqual(expandOf(script), [
    `ALTER TABLE "main"."t" RENAME COLUMN "age" TO "__uncutsql_old_age";`,
    `ALTER TABLE "main"."t" ADD COLUMN "age" TEXT;`,
  ]);
  assert.match(script, /^-- main\.t\.__uncutsql_old_age still holds the old values\.$/m);
  assert.deepEqual(rebuiltTables(plan), ["t"]);
  const database = applied(
    table("TEXT"),
    "INSERT INTO t VALUES (1, \x2736\x27, NULL)",
    up,
    "UPDATE t SET age = __uncutsql_old_age;",
  );
  database.exec(
    script.replace("-- Contract", "UPDATE t SET age = __uncutsql_old_age;\n-- Contract"),
  );
  assert.deepEqual(columnsOf(database, "t"), ["id", "age", "z"]);
  assert.deepEqual(rowsOf(database, "SELECT * FROM t"), [{ age: "36", id: 1, z: null }]);
});

test("the down of a migrated non-STRICT type change stashes the new column", () => {
  const table = (type: string) =>
    `CREATE TABLE t (id INTEGER PRIMARY KEY, age ${type} NOT NULL, z TEXT)`;
  const { plan, sql: script, up } = mirrored(table("TEXT"), table("INTEGER"));
  assert.deepEqual(expandOf(script), [
    `ALTER TABLE "main"."t" RENAME COLUMN "age" TO "__uncutsql_old_age";`,
    `ALTER TABLE "main"."t" ADD COLUMN "age" TEXT;`,
  ]);
  assert.doesNotMatch(script, /uncutsql-down unavailable/);
  assert.deepEqual(rebuiltTables(plan), ["t"]);
  const database = applied(
    table("TEXT"),
    "INSERT INTO t VALUES (1, '36', NULL)",
    up,
    "UPDATE t SET age = CAST(__uncutsql_old_age AS INTEGER);",
  );
  database.exec(
    script.replace("-- Contract", "UPDATE t SET age = __uncutsql_old_age;\n-- Contract"),
  );
  assert.deepEqual(columnsOf(database, "t"), ["id", "age", "z"]);
  assert.deepEqual(rowsOf(database, "SELECT * FROM t"), [{ age: "36", id: 1, z: null }]);
});

test("a down that re-creates nothing is unchanged", () => {
  const before = "CREATE TABLE t (a)";
  const { down, next, previous, sql: script } = mirrored(before, "CREATE TABLE t (a, b)");
  const { down: _, ...unmarked } = down;
  assert.equal(
    script,
    Effect.runSync(
      Effect.flatMap(sqliteLowering().lowerMigration(unmarked, next, previous), (plan) =>
        sqliteLowering().encodeMigration(plan),
      ),
    ),
  );
  assert.doesNotMatch(script, /-- Expand/);
});

test("a migration without a migrate answer has no phases", () => {
  const { plan, sql: script } = draft("CREATE TABLE t (a, b)", "CREATE TABLE t (a, c)", {
    b: { action: "rename", target: "c" },
  });
  assert.equal(plan.fill, undefined);
  assert.doesNotMatch(script, /-- Expand|RENAME COLUMN|BEGIN IMMEDIATE/);
});

for (const [name, before, after, code, message] of [
  [
    "a non-constant default",
    "CREATE TABLE t (a, old)",
    "CREATE TABLE t (a, b DEFAULT CURRENT_TIMESTAMP)",
    "UnsupportedColumnAddition",
    /"b".*constant default/,
  ],
  [
    "a stored generated column",
    "CREATE TABLE t (a, old)",
    "CREATE TABLE t (a, b AS (a) STORED)",
    "UnsupportedColumnAddition",
    /"b".*stored generated/,
  ],
  [
    "an order it cannot satisfy",
    "CREATE TABLE t (a, old); CREATE INDEX n ON t (a)",
    "CREATE TABLE t (a); CREATE TABLE n (a)",
    "UnsatisfiableOrder",
    /creating table .*"n".*removing index .*"n"/,
  ],
  [
    "a taken temporary column name",
    "CREATE TABLE t (a TEXT, __uncutsql_old_a)",
    "CREATE TABLE t (a INTEGER, __uncutsql_old_a)",
    "TemporaryNameCollision",
    /"__uncutsql_old_a" already exists/,
  ],
  [
    "a taken temporary table name",
    "CREATE TABLE t (a); CREATE TABLE __uncutsql_old_t (a)",
    "CREATE TABLE __uncutsql_old_t (a); CREATE VIEW t AS SELECT a FROM __uncutsql_old_t",
    "TemporaryNameCollision",
    /__uncutsql_old_t.*already exists/,
  ],
] as const) {
  test(`a draft refuses ${name}`, () => {
    assert.throws(
      () => draft(before, after),
      (error: Error) => {
        const cause = error as MigrationPlanError;
        assert.equal(cause.diagnostics?.[0]?.code, code, error.message);
        assert.match(cause.diagnostics[0]!.message, message);
        return true;
      },
    );
  });
}
