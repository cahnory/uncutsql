// Lowering and encoding of ADR 0014 (Decisions 1 to 3): one `unsupported/<case>` fixture per
// diagnostic code, the order of each phase, each row of the in-place table, index restoration, the
// empty plan, warnings and the envelope. Native execution of the same code lives in
// `tests/native/migrations.ts`.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { EncodeError } from "@uncutsql/codec";
import { planDownMigration } from "@uncutsql/core";
import type { DatabaseMigration, DatabaseSchema } from "@uncutsql/core";

import {
  encodeMigration,
  fromDatabaseSchema,
  lowerMigration,
  MigrationPlanError,
} from "../src/index.ts";
import type { MigrationDiagnosticCode, MigrationPlan } from "../src/index.ts";
import { scriptStatements } from "./native/migrations.ts";
import { caseModel, caseResolutions, modelOf, upMigration } from "./workflow.ts";
import type { Resolutions } from "./workflow.ts";

const unsupported = new URL("./fixtures/migrations/unsupported/", import.meta.url);

const lower = (migration: DatabaseMigration, before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.runSync(Effect.result(lowerMigration(migration, before, after)));

const planOf = (beforeSql: string, afterSql: string, resolutions?: Resolutions): MigrationPlan => {
  const before = modelOf(beforeSql);
  const after = modelOf(afterSql);
  const result = lower(upMigration(before, after, resolutions), before, after);
  assert.ok(Result.isSuccess(result), Result.isFailure(result) ? result.failure.message : "");
  return result.success;
};

const sqlOf = (beforeSql: string, afterSql: string, resolutions?: Resolutions): string =>
  Effect.runSync(encodeMigration(planOf(beforeSql, afterSql, resolutions)));

/** The statements of a script, without the envelope and warnings. */
const statements = (text: string): readonly string[] =>
  scriptStatements(text).filter((item) => item !== "BEGIN" && item !== "COMMIT");

/** Asserts that the statements starting with each prefix appear in this order. */
const assertOrder = (text: string, prefixes: readonly string[]) => {
  const lines = statements(text);
  const positions = prefixes.map((prefix) => {
    const index = lines.findIndex((line) => line.startsWith(prefix));
    assert.ok(index >= 0, `${prefix} in\n${text}`);
    return index;
  });
  assert.deepEqual(
    positions,
    positions.toSorted((left, right) => left - right),
    `${prefixes.join(" < ")} in\n${text}`,
  );
};

// ---------------------------------------------------------------------------
// Unsupported changes: one fixture per diagnostic code.

const cases = globSync("*/expected.json", { cwd: unsupported })
  .map((file) => file.slice(0, -"/expected.json".length))
  .toSorted();

const expectedOf = (name: string) =>
  JSON.parse(readFileSync(new URL(`${name}/expected.json`, unsupported), "utf8")) as readonly {
    readonly code: MigrationDiagnosticCode;
  }[];

/** Every code lowering reports; the record type fails to compile if one is missing. */
const diagnosticCodes: { readonly [Code in MigrationDiagnosticCode]: true } = {
  ForeignKeyCycle: true,
  PredefinedNamespace: true,
  ReservedName: true,
  RetainedForeignKey: true,
  UnsupportedAccessMethod: true,
  UnsupportedCast: true,
  UnsupportedComment: true,
  UnsupportedConversion: true,
  UnsupportedEnum: true,
  UnsupportedEventTrigger: true,
  UnsupportedExtension: true,
  UnsupportedExternal: true,
  UnsupportedForeignData: true,
  UnsupportedFunction: true,
  UnsupportedLanguage: true,
  UnsupportedNamespace: true,
  UnsupportedNamespaceChange: true,
  UnsupportedOperator: true,
  UnsupportedOperatorFamily: true,
  UnsupportedPolicy: true,
  UnsupportedPublication: true,
  UnsupportedRule: true,
  UnsupportedSecurityLabel: true,
  UnsupportedSequence: true,
  UnsupportedStatistics: true,
  UnsupportedSubscription: true,
  UnsupportedTableOption: true,
  UnsupportedTextSearch: true,
  UnsupportedTransform: true,
  UnsupportedTrigger: true,
  UnsupportedTypeChange: true,
  ViewCycle: true,
  ViewReferencesMissingRelation: true,
};

test("every diagnostic code has an unsupported fixture", () => {
  const codes = new Set(cases.flatMap((name) => expectedOf(name).map((item) => item.code)));
  assert.deepEqual([...codes].toSorted(), Object.keys(diagnosticCodes).toSorted());
});

for (const name of cases) {
  test(`unsupported/${name} fails with its diagnostics`, () => {
    const directory = new URL(`${name}/`, unsupported);
    const before = caseModel(directory, "before");
    const after = caseModel(directory, "after");
    const result = lower(upMigration(before, after, caseResolutions(directory)), before, after);
    assert.ok(Result.isFailure(result), `${name} lowers`);
    assert.ok(result.failure instanceof MigrationPlanError, result.failure.message);
    assert.deepEqual(
      result.failure.diagnostics.map(({ code, column, table }) => ({
        code,
        ...(column === undefined ? {} : { column }),
        table,
      })),
      expectedOf(name),
    );
    for (const item of result.failure.diagnostics) {
      // Every message names the object and the remedy.
      assert.match(item.message, /; [a-z]/, item.message);
    }
  });
}

test("fromDatabaseSchema refuses extensions by name", () => {
  const model = caseModel(new URL("unsupported-extension/", unsupported), "after");
  assert.throws(
    () => Effect.runSync(fromDatabaseSchema(model)),
    /Extension hstore cannot be written: the DuckDB subset has no extensions yet; Extension citext cannot be written/,
  );
});

test("fromDatabaseSchema refuses externals by name", () => {
  const model = caseModel(new URL("unsupported-external/", unsupported), "after");
  assert.throws(
    () => Effect.runSync(fromDatabaseSchema(model)),
    /External table auth\.users cannot be written: the DuckDB subset has no external objects yet/,
  );
});

test("values the subset cannot write fail as fromDatabaseSchema refuses them", () => {
  const before = modelOf("");
  const after = modelOf("CREATE TABLE t (a INTEGER)");
  const broken: DatabaseSchema = {
    ...after,
    tables: [{ ...after.tables[0]!, columns: [{ ...after.tables[0]!.columns[0]!, key: "x" }] }],
  };
  const result = lower(upMigration(before, after), before, broken);
  assert.ok(Result.isFailure(result) && result.failure instanceof EncodeError);
});

// ---------------------------------------------------------------------------
// Ordering (Decision 2) for whole objects. Phases 4, 5, 7, 8 and 10 are covered with alterations
// and rebuilds below.

test("phase 1 guards each drop_if_empty table and column first, labelled in declared spellings", () => {
  const sql = sqlOf(
    `CREATE SCHEMA App; CREATE TABLE App."Audit" (id INTEGER); CREATE TABLE App.Account (id INTEGER, "Note" VARCHAR)`,
    "CREATE SCHEMA App; CREATE TABLE App.Account (id INTEGER)",
    {
      "app.account.note": { action: "drop_if_empty" },
      "app.audit": { action: "drop_if_empty" },
    },
  );
  const lines = statements(sql);
  assert.deepEqual(lines.slice(0, 2), [
    `SELECT error('drop_if_empty: App.Audit contains data') FROM App.Audit LIMIT 1`,
    `SELECT error('drop_if_empty: App.Account.Note contains data') FROM App.Account WHERE Note IS NOT NULL LIMIT 1`,
  ]);
  assertOrder(sql, ["SELECT error", "DROP TABLE App.Audit", "ALTER TABLE App.Account DROP COLUMN"]);
});

test("phase 1 guards a down migration's created tables and added columns", () => {
  const before = modelOf("CREATE TABLE t (a INTEGER)");
  const after = modelOf("CREATE TABLE t (a INTEGER, b INTEGER); CREATE TABLE u (a INTEGER)");
  const down = planDownMigration(upMigration(before, after));
  assert.ok(typeof down !== "string");
  const result = lower(down, after, before);
  assert.ok(Result.isSuccess(result), Result.isFailure(result) ? result.failure.message : "");
  assert.deepEqual(
    result.success.statements.filter((item) => item._tag === "Guard"),
    [
      {
        _tag: "Guard",
        column: "b",
        message: "drop_if_empty: main.t.b contains data",
        table: { name: "t", schema: "main" },
      },
      {
        _tag: "Guard",
        message: "drop_if_empty: main.u contains data",
        table: { name: "u", schema: "main" },
      },
    ],
  );
});

test("phase 2 creates schemas before their tables (phase 9)", () => {
  assertOrder(sqlOf("", "CREATE SCHEMA app; CREATE TABLE app.t (a INTEGER)"), [
    "CREATE SCHEMA app",
    "CREATE TABLE app.t",
  ]);
});

test("phase 13 drops schemas after their tables and views", () => {
  assertOrder(
    sqlOf(
      "CREATE SCHEMA app; CREATE TABLE app.t (a INTEGER); CREATE VIEW app.v AS SELECT a FROM app.t",
      "",
      { "app.t": { action: "drop" } },
    ),
    ["DROP VIEW app.v", "DROP TABLE app.t", "DROP SCHEMA app"],
  );
});

test("the predefined main schema is never created", () => {
  assert.equal(sqlOf("", ""), "");
  assert.doesNotMatch(sqlOf("", "CREATE TABLE t (a INTEGER)"), /CREATE SCHEMA/);
});

test("phase 3 drops affected views, readers first, before tables (phase 6)", () => {
  const sql = sqlOf(
    `CREATE TABLE t (a INTEGER); CREATE TABLE u (a INTEGER);
     CREATE VIEW v AS SELECT a FROM t; CREATE VIEW w AS SELECT a FROM v;
     CREATE VIEW x AS SELECT a FROM u`,
    "CREATE TABLE u (a INTEGER); CREATE VIEW x AS SELECT a FROM u",
    { "main.t": { action: "drop" } },
  );
  assertOrder(sql, ["DROP VIEW main.w", "DROP VIEW main.v", "DROP TABLE main.t"]);
  assert.doesNotMatch(sql, /VIEW main\.x/);
});

test("phase 3 resolves an unqualified view reference in the view's schema, then in main", () => {
  const sql = sqlOf(
    `CREATE SCHEMA app; CREATE TABLE t (a INTEGER); CREATE TABLE app.t (a INTEGER);
     CREATE VIEW app.v AS SELECT a FROM t; CREATE VIEW app.w AS SELECT a FROM main.t`,
    `CREATE SCHEMA app; CREATE TABLE t (a INTEGER);
     CREATE VIEW app.w AS SELECT a FROM main.t`,
    { "app.t": { action: "drop" }, "app.v": { action: "drop" } },
  );
  assert.deepEqual(statements(sql), ["DROP VIEW app.v", "DROP TABLE app.t"]);
});

test("phases 3 and 12: a replaced view is dropped and created again with its readers", () => {
  const sql = sqlOf(
    `CREATE TABLE t (a INTEGER, b INTEGER); CREATE VIEW v AS SELECT a FROM t;
     CREATE VIEW w AS SELECT a FROM v; CREATE VIEW x AS SELECT b FROM t`,
    `CREATE TABLE t (a INTEGER, b INTEGER); CREATE VIEW v AS SELECT a, b FROM t;
     CREATE VIEW w AS SELECT a FROM v; CREATE VIEW x AS SELECT b FROM t`,
  );
  assert.deepEqual(statements(sql), [
    "DROP VIEW main.w",
    "DROP VIEW main.v",
    "CREATE VIEW main.v AS SELECT a, b FROM t",
    "CREATE VIEW main.w AS SELECT a FROM v",
  ]);
});

test("phase 6 drops one table per statement, children first, self-references included", () => {
  const plan = planOf(
    `CREATE TABLE a (id INTEGER PRIMARY KEY, parent INTEGER REFERENCES a);
     CREATE TABLE b (id INTEGER PRIMARY KEY, a INTEGER REFERENCES a);
     CREATE TABLE c (b INTEGER REFERENCES b)`,
    "",
    {
      "main.a": { action: "drop" },
      "main.b": { action: "drop" },
      "main.c": { action: "drop" },
    },
  );
  const sql = Effect.runSync(encodeMigration(plan));
  assert.deepEqual(statements(sql), [
    "DROP TABLE main.c",
    "DROP TABLE main.b",
    "DROP TABLE main.a",
  ]);
  assert.deepEqual(
    plan.warnings.map((item) => [item.code, item.table.name]),
    [
      ["TableDataLoss", "c"],
      ["TableDataLoss", "b"],
      ["TableDataLoss", "a"],
    ],
  );
});

test("phases 9, 11 and 12: tables parents first with constraints inline, then indexes and views", () => {
  const sql = sqlOf(
    "",
    `CREATE TABLE p (id INTEGER PRIMARY KEY, parent INTEGER REFERENCES p);
     CREATE TABLE c (id INTEGER UNIQUE, p INTEGER REFERENCES p CHECK (p > 0));
     CREATE INDEX c_p ON c (p); CREATE INDEX p_parent ON p (parent);
     CREATE VIEW v AS SELECT p FROM c; CREATE VIEW w AS SELECT p FROM v`,
  );
  assertOrder(sql, [
    "CREATE TABLE main.p",
    "CREATE TABLE main.c",
    "CREATE INDEX p_parent",
    "CREATE INDEX c_p",
    "CREATE VIEW main.v",
    "CREATE VIEW main.w",
  ]);
  const created = statements(sql).find((item) => item.startsWith("CREATE TABLE main.c"))!;
  assert.match(created, /UNIQUE \(id\)/);
  assert.match(created, /FOREIGN KEY \(p\) REFERENCES main\.p \(id\)/);
  assert.match(created, /CHECK \(p > 0\)/);
  assert.doesNotMatch(sql, /CONSTRAINT|IF NOT EXISTS/);
});

// ---------------------------------------------------------------------------
// In-place alterations (Decision 1): each row stays in place, or rebuilds the table.

/** The TableRebuilt messages of a migration, which name each rebuilt table and its reasons. */
const rebuildReasons = (beforeSql: string, afterSql: string, resolutions?: Resolutions): string => {
  const plan = planOf(beforeSql, afterSql, resolutions);
  const messages = plan.warnings.filter((item) => item.code === "TableRebuilt");
  assert.ok(messages.length, "lowers in place");
  assert.ok(
    plan.statements.every((item) => item._tag !== "AlterTable" && item._tag !== "RenameTable"),
    "a rebuilt table is not altered in place",
  );
  return messages.map((item) => item.message).join("\n");
};

const inPlace = (beforeSql: string, afterSql: string, resolutions?: Resolutions) =>
  statements(sqlOf(beforeSql, afterSql, resolutions));

test("phase 8 orders the actions of a table, one per statement, with their warnings", () => {
  const plan = planOf(
    "CREATE TABLE t (id INTEGER, gone INTEGER, a INTEGER, n INTEGER, d INTEGER)",
    "CREATE TABLE t (id INTEGER PRIMARY KEY, a2 INTEGER, n BIGINT, d INTEGER DEFAULT 1, e INTEGER UNIQUE)",
    { "main.t.a": { action: "rename", target: "a2" }, "main.t.gone": { action: "drop" } },
  );
  assert.deepEqual(statements(Effect.runSync(encodeMigration(plan))), [
    "ALTER TABLE main.t DROP COLUMN gone",
    "ALTER TABLE main.t RENAME COLUMN a TO a2",
    "ALTER TABLE main.t ALTER COLUMN n SET DATA TYPE BIGINT",
    "ALTER TABLE main.t ALTER COLUMN d SET DEFAULT 1",
    "ALTER TABLE main.t ALTER COLUMN id SET NOT NULL",
    "ALTER TABLE main.t ADD COLUMN e INTEGER",
    "ALTER TABLE main.t ADD PRIMARY KEY (id)",
    "ALTER TABLE main.t ADD UNIQUE (e)",
  ]);
  assert.deepEqual(
    plan.warnings.map((item) => [item.code, item.column]),
    [
      ["ColumnDataLoss", "gone"],
      ["TypeConversion", "n"],
      ["RowsMayFail", "id"],
      ["RowsMayFail", "id"],
      ["RowsMayFail", "e"],
    ],
  );
});

test("ColumnAdded: after every column in place; elsewhere or in a key, check or generation, rebuilt", () => {
  assert.deepEqual(
    inPlace("CREATE TABLE t (a INTEGER)", "CREATE TABLE t (a INTEGER, b INTEGER NOT NULL)"),
    ["ALTER TABLE main.t ADD COLUMN b INTEGER NOT NULL"],
  );
  assert.deepEqual(
    planOf(
      "CREATE TABLE t (a INTEGER)",
      "CREATE TABLE t (a INTEGER, b INTEGER NOT NULL)",
    ).warnings.map((item) => item.code),
    ["RowsMayFail"],
  );
  assert.match(
    rebuildReasons("CREATE TABLE t (a INTEGER)", "CREATE TABLE t (b INTEGER, a INTEGER)"),
    /column b is not added after every existing column/,
  );
  assert.match(
    rebuildReasons(
      "CREATE TABLE t (a INTEGER)",
      "CREATE TABLE t (a INTEGER, b INTEGER PRIMARY KEY)",
    ),
    /column b is added in a primary key/,
  );
  assert.match(
    rebuildReasons(
      "CREATE TABLE t (a INTEGER)",
      "CREATE TABLE t (a INTEGER, b INTEGER CHECK (b > 0))",
    ),
    /column b is added in a primary key, foreign key or CHECK/,
  );
  assert.match(
    rebuildReasons(
      "CREATE TABLE t (a INTEGER)",
      "CREATE TABLE t (a INTEGER, b INTEGER GENERATED ALWAYS AS (a + 1))",
    ),
    /column b is generated/,
  );
});

test("ColumnRemoved: in place unless a key, check or generation involves it or a key follows it", () => {
  const drop = (column: string) => ({ [`main.t.${column}`]: { action: "drop" as const } });
  assert.deepEqual(
    inPlace("CREATE TABLE t (a INTEGER, b INTEGER)", "CREATE TABLE t (a INTEGER)", drop("b")),
    ["ALTER TABLE main.t DROP COLUMN b"],
  );
  for (const before of [
    "CREATE TABLE t (a INTEGER, b INTEGER UNIQUE)",
    "CREATE TABLE t (a INTEGER, b INTEGER, CHECK (a < b))",
    "CREATE TABLE t (a INTEGER, b INTEGER, c INTEGER GENERATED ALWAYS AS (b + 1))",
  ]) {
    const after = before.includes("GENERATED")
      ? "CREATE TABLE t (a INTEGER, c INTEGER GENERATED ALWAYS AS (a + 1))"
      : "CREATE TABLE t (a INTEGER)";
    assert.match(rebuildReasons(before, after, drop("b")), /column b is removed while/, before);
  }
  assert.match(
    rebuildReasons(
      "CREATE TABLE t (a INTEGER, b INTEGER PRIMARY KEY)",
      "CREATE TABLE t (b INTEGER PRIMARY KEY)",
      drop("a"),
    ),
    /column a is removed before a key column/,
  );
});

test("ColumnRenamed: in place unless it is a foreign-key column", () => {
  assert.deepEqual(
    inPlace(
      "CREATE TABLE t (a INTEGER CHECK (a > 0))",
      "CREATE TABLE t (b INTEGER CHECK (b > 0))",
      { "main.t.a": { action: "rename", target: "b" } },
    ),
    ["ALTER TABLE main.t RENAME COLUMN a TO b"],
  );
  assert.match(
    rebuildReasons(
      "CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE c (p INTEGER REFERENCES p)",
      "CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE c (q INTEGER REFERENCES p)",
      { "main.c.p": { action: "rename", target: "q" } },
    ),
    /foreign-key column p is renamed/,
  );
});

test("ColumnChanged, data type: in place unless a key, check or generation involves it", () => {
  assert.deepEqual(inPlace("CREATE TABLE t (a INTEGER)", "CREATE TABLE t (a VARCHAR)"), [
    "ALTER TABLE main.t ALTER COLUMN a SET DATA TYPE VARCHAR",
  ]);
  for (const [before, after] of [
    ["CREATE TABLE t (a INTEGER UNIQUE)", "CREATE TABLE t (a BIGINT UNIQUE)"],
    ["CREATE TABLE t (a INTEGER CHECK (a > 0))", "CREATE TABLE t (a BIGINT CHECK (a > 0))"],
    [
      "CREATE TABLE t (a INTEGER, g INTEGER GENERATED ALWAYS AS (a + 1))",
      "CREATE TABLE t (a BIGINT, g INTEGER GENERATED ALWAYS AS (a + 1))",
    ],
  ] as const) {
    assert.match(rebuildReasons(before, after), /column a changes type while/, before);
  }
  assert.match(
    rebuildReasons(
      "CREATE TABLE t (s STRUCT(x INTEGER) UNIQUE)",
      "CREATE TABLE t (s STRUCT(x INTEGER, y INTEGER) UNIQUE)",
    ),
    /column s changes type while/,
  );
});

/** The SET DATA TYPE statements and the warning codes of a single-table type change. */
const nested = (beforeType: string, afterType: string) => {
  const plan = planOf(`CREATE TABLE t (c ${beforeType})`, `CREATE TABLE t (c ${afterType})`);
  return {
    messages: plan.warnings.map((item) => item.message),
    sql: statements(Effect.runSync(encodeMigration(plan))),
    warnings: plan.warnings.map((item) => item.code),
  };
};

test("ColumnChanged, nested data type: SET DATA TYPE in place with the warnings of fact 5", () => {
  const cases: readonly (readonly [string, string, readonly string[]])[] = [
    // Struct field additions, removals, reorders and case-only renames.
    ["STRUCT(a INTEGER)", "STRUCT(a INTEGER, b VARCHAR)", ["TypeConversion"]],
    ["STRUCT(a INTEGER, b VARCHAR)", "STRUCT(a INTEGER)", ["ColumnDataLoss"]],
    ["STRUCT(a INTEGER, b VARCHAR)", "STRUCT(b VARCHAR, a INTEGER)", ["TypeConversion"]],
    ["STRUCT(a INTEGER)", "STRUCT(A INTEGER)", ["TypeConversion"]],
    [
      "STRUCT(a INTEGER, b VARCHAR)",
      "STRUCT(a BIGINT, c VARCHAR)",
      ["ColumnDataLoss", "TypeConversion"],
    ],
    ["STRUCT(a INTEGER, b VARCHAR)[]", "STRUCT(a INTEGER)[]", ["ColumnDataLoss"]],
    // Collections.
    ["INTEGER[]", "BIGINT[]", ["TypeConversion"]],
    ["MAP(VARCHAR, INTEGER)", "MAP(VARCHAR, VARCHAR)", ["TypeConversion"]],
    ["INTEGER[2]", "INTEGER[]", ["TypeConversion"]],
    ["INTEGER[]", "INTEGER[2]", ["RowsMayFail"]],
    ["INTEGER[2]", "INTEGER[3]", ["RowsMayFail"]],
    // ENUM values and UNION members.
    ["ENUM('a', 'b')", "ENUM('a', 'b', 'c')", ["TypeConversion"]],
    ["ENUM('a', 'b')", "ENUM('a')", ["RowsMayFail"]],
    ["UNION(n INTEGER)", "UNION(n INTEGER, s VARCHAR)", ["TypeConversion"]],
    ["UNION(n INTEGER, s VARCHAR)", "UNION(n INTEGER)", ["RowsMayFail"]],
  ];
  for (const [before, after, warnings] of cases) {
    const result = nested(before, after);
    assert.equal(result.sql.length, 1, `${before} → ${after}`);
    assert.match(result.sql[0]!, /^ALTER TABLE main\.t ALTER COLUMN c SET DATA TYPE /);
    assert.deepEqual(result.warnings, warnings, `${before} → ${after}`);
  }
  assert.match(
    nested("STRUCT(a INTEGER, b VARCHAR)[]", "STRUCT(a INTEGER)[]").messages[0]!,
    /values of field b of c\.element are dropped/,
  );
  assert.match(
    nested("ENUM('a', 'b')", "ENUM('a')").messages[0]!,
    /fails the migration if a value of c holds 'b'/,
  );
  assert.deepEqual(
    inPlace("CREATE TABLE t (s STRUCT(a INTEGER))", "CREATE TABLE t (s STRUCT(A INTEGER))"),
    ["ALTER TABLE main.t ALTER COLUMN s SET DATA TYPE STRUCT(A INTEGER)"],
  );
});

test("a struct change that keeps no field gives UnsupportedTypeChange, in a list too", () => {
  for (const [before, after] of [
    ["STRUCT(a INTEGER)", "STRUCT(b INTEGER)"],
    ["STRUCT(a INTEGER)[]", "STRUCT(b INTEGER)[]"],
    ["STRUCT(s STRUCT(a INTEGER))", "STRUCT(s STRUCT(b INTEGER))"],
  ] as const) {
    const beforeModel = modelOf(`CREATE TABLE t (c ${before}, d INTEGER)`);
    const afterModel = modelOf(`CREATE TABLE t (c ${after}, d BIGINT)`);
    const result = lower(upMigration(beforeModel, afterModel), beforeModel, afterModel);
    assert.ok(Result.isFailure(result) && result.failure instanceof MigrationPlanError, before);
    assert.deepEqual(
      result.failure.diagnostics.map(({ code, column }) => [code, column]),
      [["UnsupportedTypeChange", "c"]],
    );
    assert.match(result.failure.message, /add a new column, then remove the old one/);
  }
});

test("ColumnChanged, default and NOT NULL: in place, but a primary key cannot be dropped", () => {
  assert.deepEqual(
    inPlace(
      "CREATE TABLE t (a INTEGER DEFAULT 1, b INTEGER NOT NULL, c INTEGER)",
      "CREATE TABLE t (a INTEGER, b INTEGER, c INTEGER NOT NULL DEFAULT 2)",
    ),
    [
      "ALTER TABLE main.t ALTER COLUMN a DROP DEFAULT",
      "ALTER TABLE main.t ALTER COLUMN c SET DEFAULT 2",
      "ALTER TABLE main.t ALTER COLUMN b DROP NOT NULL",
      "ALTER TABLE main.t ALTER COLUMN c SET NOT NULL",
    ],
  );
  assert.match(
    rebuildReasons("CREATE TABLE t (a INTEGER PRIMARY KEY)", "CREATE TABLE t (a INTEGER)"),
    /removes or changes a PrimaryKey constraint/,
  );
});

test("the physical set adds keys in place; any other unmatched entry needs a rebuild", () => {
  assert.deepEqual(
    inPlace(
      "CREATE TABLE t (a INTEGER, b INTEGER)",
      "CREATE TABLE t (a INTEGER, b INTEGER UNIQUE)",
    ),
    ["ALTER TABLE main.t ADD UNIQUE (b)"],
  );
  for (const [before, after, reason] of [
    ["CREATE TABLE t (a INTEGER)", "CREATE TABLE t (a INTEGER CHECK (a > 0))", "adds a Check"],
    [
      "CREATE TABLE t (a INTEGER CHECK (a > 0))",
      "CREATE TABLE t (a INTEGER CHECK (a > 1))",
      "removes or changes a Check",
    ],
    [
      "CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE t (a INTEGER)",
      "CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE t (a INTEGER REFERENCES p)",
      "adds a ForeignKey",
    ],
    [
      "CREATE TABLE t (a INTEGER UNIQUE, b INTEGER)",
      "CREATE TABLE t (a INTEGER, b INTEGER)",
      "removes or changes a Unique",
    ],
    [
      "CREATE TABLE t (a INTEGER PRIMARY KEY, b INTEGER)",
      "CREATE TABLE t (a INTEGER, b INTEGER PRIMARY KEY)",
      "removes or changes a PrimaryKey",
    ],
    [
      "CREATE TABLE t (a INTEGER, b INTEGER); CREATE INDEX t_b ON t (b)",
      "CREATE TABLE t (a INTEGER UNIQUE, b INTEGER); CREATE INDEX t_b ON t (b)",
      "gets a key while it has an index",
    ],
  ] as const) {
    assert.ok(rebuildReasons(before, after).includes(reason), `${after}: ${reason}`);
  }
});

test("generation and column order changes need a rebuild", () => {
  assert.match(
    rebuildReasons(
      "CREATE TABLE t (a INTEGER, g INTEGER GENERATED ALWAYS AS (a + 1))",
      "CREATE TABLE t (a INTEGER, g INTEGER GENERATED ALWAYS AS (a + 2))",
    ),
    /column g changes its generation/,
  );
  assert.match(
    rebuildReasons(
      "CREATE TABLE t (a INTEGER, b INTEGER)",
      "CREATE TABLE t (b INTEGER, a INTEGER)",
    ),
    /its column order changes/,
  );
});

test("RenameTable: in place unless the table holds a foreign key", () => {
  assert.deepEqual(
    inPlace("CREATE TABLE t (a INTEGER)", "CREATE TABLE u (a INTEGER)", {
      "main.t": { action: "rename", target: "u" },
    }),
    ["ALTER TABLE main.t RENAME TO u"],
  );
  assert.match(
    rebuildReasons(
      "CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE c (p INTEGER REFERENCES p)",
      "CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE d (p INTEGER REFERENCES p)",
      { "main.c": { action: "rename", target: "d" } },
    ),
    /renamed while it holds a foreign key/,
  );
});

test("RenameTable across schemas is refused before any SQL: DuckDB cannot move a table", () => {
  const before = modelOf("CREATE TABLE t (a INTEGER)");
  const after = modelOf("CREATE SCHEMA b; CREATE TABLE b.t (a INTEGER)");
  const decisions: Resolutions = { "main.t": { action: "rename", target: "b.t" } };
  const result = lower(upMigration(before, after, decisions), before, after);
  assert.ok(Result.isFailure(result), "a cross-schema rename lowers");
  assert.ok(result.failure instanceof MigrationPlanError, result.failure.message);
  assert.deepEqual(
    result.failure.diagnostics.map(({ code, table }) => ({ code, table })),
    [{ code: "UnsupportedNamespaceChange", table: { name: "t", schema: "b" } }],
  );
  assert.match(result.failure.diagnostics[0]!.message, /cannot move to schema b/);
  // Options that also change are reported too, after the namespace change.
  const optioned = {
    ...after,
    tables: after.tables.map((table) => ({ ...table, options: { "duckdb:temporary": true } })),
  };
  const both = lower(upMigration(before, optioned, decisions), before, optioned);
  assert.ok(Result.isFailure(both), "a cross-schema rename with options lowers");
  assert.ok(both.failure instanceof MigrationPlanError, both.failure.message);
  assert.deepEqual(
    both.failure.diagnostics.map(({ code }) => code),
    ["UnsupportedNamespaceChange", "UnsupportedTableOption"],
  );
});

test("a referenced table takes light changes in place; heavy ones need the rebuild closure", () => {
  const parent = "CREATE TABLE c (p INTEGER REFERENCES p)";
  assert.deepEqual(
    inPlace(
      `CREATE TABLE p (id INTEGER PRIMARY KEY, a INTEGER); ${parent}`,
      `CREATE TABLE p (id INTEGER PRIMARY KEY, a INTEGER DEFAULT 1, b INTEGER); ${parent}`,
    ),
    ["ALTER TABLE main.p ALTER COLUMN a SET DEFAULT 1", "ALTER TABLE main.p ADD COLUMN b INTEGER"],
  );
  // A heavy change keeps the parent in place, between dropping and creating the child again.
  const plan = planOf(
    `CREATE TABLE p (id INTEGER PRIMARY KEY, a INTEGER); ${parent}`,
    `CREATE TABLE p (id INTEGER PRIMARY KEY, a BIGINT); ${parent}`,
  );
  assert.deepEqual(statements(Effect.runSync(encodeMigration(plan))), [
    `CREATE TEMPORARY TABLE "__uncutsql_copy_1" AS SELECT p FROM main.c`,
    "DROP TABLE main.c",
    "ALTER TABLE main.p ALTER COLUMN a SET DATA TYPE BIGINT",
    "CREATE TABLE main.c (\n  p INTEGER,\n  FOREIGN KEY (p) REFERENCES main.p (id)\n)",
    `INSERT INTO main.c (p) SELECT p FROM temp."__uncutsql_copy_1"`,
    `DROP TABLE temp."__uncutsql_copy_1"`,
  ]);
  assert.deepEqual(
    plan.warnings.map((item) => [item.code, item.table.name]),
    [
      ["TableRebuilt", "c"],
      ["TypeConversion", "p"],
    ],
  );
  assert.match(plan.warnings[0]!.message, /it references main\.p, which gets a change/);
  // A referencing table dropped in phase 6 no longer blocks.
  assert.deepEqual(
    inPlace(
      `CREATE TABLE p (id INTEGER PRIMARY KEY, a INTEGER); ${parent}`,
      "CREATE TABLE p (id INTEGER PRIMARY KEY, a BIGINT)",
      { "main.c": { action: "drop" } },
    ),
    ["DROP TABLE main.c", "ALTER TABLE main.p ALTER COLUMN a SET DATA TYPE BIGINT"],
  );
});

test("indexes: changes alone touch only those indexes; a heavy change restores every index", () => {
  const before =
    "CREATE TABLE t (a INTEGER, b INTEGER); CREATE INDEX t_a ON t (a); CREATE INDEX t_b ON t (b)";
  assert.deepEqual(
    inPlace(
      before,
      "CREATE TABLE t (a INTEGER, b INTEGER); CREATE UNIQUE INDEX t_a ON t (a); CREATE INDEX t_b ON t (b); CREATE INDEX t_ab ON t (a, b)",
    ),
    [
      "DROP INDEX main.t_a",
      "CREATE UNIQUE INDEX t_a ON main.t (a)",
      "CREATE INDEX t_ab ON main.t (a, b)",
    ],
  );
  // Light changes keep the indexes.
  assert.deepEqual(
    inPlace(
      before,
      "CREATE TABLE t (a INTEGER DEFAULT 1, b INTEGER, c INTEGER); CREATE INDEX t_a ON t (a); CREATE INDEX t_b ON t (b)",
    ),
    ["ALTER TABLE main.t ALTER COLUMN a SET DEFAULT 1", "ALTER TABLE main.t ADD COLUMN c INTEGER"],
  );
  // A heavy change drops every index in phase 4 and creates it again in phase 11, after views go.
  const sql = sqlOf(
    `${before}; CREATE VIEW v AS SELECT a FROM t`,
    "CREATE TABLE t (a INTEGER, b BIGINT); CREATE INDEX t_a ON t (a); CREATE INDEX t_b ON t (b); CREATE VIEW v AS SELECT a FROM t",
  );
  assert.deepEqual(statements(sql), [
    "DROP VIEW main.v",
    "DROP INDEX main.t_a",
    "DROP INDEX main.t_b",
    "ALTER TABLE main.t ALTER COLUMN b SET DATA TYPE BIGINT",
    "CREATE INDEX t_a ON main.t (a)",
    "CREATE INDEX t_b ON main.t (b)",
    "CREATE VIEW main.v AS SELECT a FROM t",
  ]);
  // NOT NULL on a new column is heavy too: an index blocks it.
  assert.deepEqual(
    inPlace(
      "CREATE TABLE t (a INTEGER); CREATE INDEX t_a ON t (a)",
      "CREATE TABLE t (a INTEGER, b INTEGER NOT NULL DEFAULT 0); CREATE INDEX t_a ON t (a)",
    ),
    [
      "DROP INDEX main.t_a",
      "ALTER TABLE main.t ADD COLUMN b INTEGER NOT NULL DEFAULT 0",
      "CREATE INDEX t_a ON main.t (a)",
    ],
  );
});

test("phases 3, 4, 7, 8 and 11 around a table rename", () => {
  assert.deepEqual(
    inPlace(
      "CREATE TABLE t (a INTEGER); CREATE INDEX t_a ON t (a); CREATE VIEW v AS SELECT a FROM t",
      "CREATE TABLE u (a INTEGER, b INTEGER); CREATE INDEX t_a ON u (a); CREATE VIEW v AS SELECT a FROM u",
      { "main.t": { action: "rename", target: "u" } },
    ),
    [
      "DROP VIEW main.v",
      "DROP INDEX main.t_a",
      "ALTER TABLE main.t RENAME TO u",
      "ALTER TABLE main.u ADD COLUMN b INTEGER",
      "CREATE INDEX t_a ON main.u (a)",
      "CREATE VIEW main.v AS SELECT a FROM u",
    ],
  );
});

// ---------------------------------------------------------------------------
// Rebuilds (Decision 1, "Rebuild procedure") and the referencing closure.

test("the closure rebuilds a child, a grandchild and a self-reference, in copy-phase order", () => {
  const tables = (pType: string) =>
    `CREATE TABLE p (id INTEGER PRIMARY KEY, a ${pType}, CHECK (a > 0));
     CREATE TABLE c (id INTEGER PRIMARY KEY, p INTEGER REFERENCES p, up INTEGER REFERENCES c);
     CREATE TABLE g (id INTEGER, c INTEGER REFERENCES c);
     CREATE TABLE other (id INTEGER PRIMARY KEY);
     CREATE INDEX c_p ON c (p); CREATE VIEW v AS SELECT c FROM g`;
  const plan = planOf(tables("INTEGER"), tables("BIGINT"));
  const sql = Effect.runSync(encodeMigration(plan));
  assert.deepEqual(statements(sql), [
    "DROP VIEW main.v",
    "DROP INDEX main.c_p",
    `CREATE TEMPORARY TABLE "__uncutsql_copy_1" AS SELECT id, a FROM main.p`,
    `CREATE TEMPORARY TABLE "__uncutsql_copy_2" AS SELECT id, p, up FROM main.c`,
    `CREATE TEMPORARY TABLE "__uncutsql_copy_3" AS SELECT id, c FROM main.g`,
    "DROP TABLE main.g",
    "DROP TABLE main.c",
    "DROP TABLE main.p",
    "CREATE TABLE main.p (\n  id INTEGER,\n  a BIGINT,\n  PRIMARY KEY (id),\n  CHECK (a > 0)\n)",
    "CREATE TABLE main.c (\n  id INTEGER,\n  p INTEGER,\n  up INTEGER,\n  PRIMARY KEY (id),\n  FOREIGN KEY (p) REFERENCES main.p (id),\n  FOREIGN KEY (up) REFERENCES main.c (id)\n)",
    "CREATE TABLE main.g (\n  id INTEGER,\n  c INTEGER,\n  FOREIGN KEY (c) REFERENCES main.c (id)\n)",
    `INSERT INTO main.p (id, a) SELECT id, CAST(a AS BIGINT) FROM temp."__uncutsql_copy_1"`,
    `INSERT INTO main.c (id, p, up) SELECT id, p, up FROM temp."__uncutsql_copy_2"`,
    `INSERT INTO main.g (id, c) SELECT id, c FROM temp."__uncutsql_copy_3"`,
    `DROP TABLE temp."__uncutsql_copy_1"`,
    `DROP TABLE temp."__uncutsql_copy_2"`,
    `DROP TABLE temp."__uncutsql_copy_3"`,
    "CREATE INDEX c_p ON main.c (p)",
    "CREATE VIEW main.v AS SELECT c FROM g",
  ]);
  assert.deepEqual(
    plan.warnings.map((item) => [item.code, item.table.name]),
    [
      ["TableRebuilt", "p"],
      ["TypeConversion", "p"],
      ["TableRebuilt", "c"],
      ["RowsMayFail", "c"],
      ["TableRebuilt", "g"],
    ],
  );
  const messages = plan.warnings.map((item) => item.message);
  assert.match(messages[0]!, /^Rebuilding table main\.p copies every row \(column a changes type/);
  assert.match(
    messages[2]!,
    /main\.c copies every row \(it references main\.p, which is rebuilt\)/,
  );
  // DuckDB checks a foreign key against earlier statements only (native rebuild-closure case).
  assert.match(messages[3]!, /fails the migration if a row references a row of the same table/);
  assert.match(messages[4]!, /it references main\.c, which is rebuilt/);

  // A heavy change of a self-referencing table rebuilds it.
  assert.match(
    rebuildReasons(
      "CREATE TABLE t (id INTEGER PRIMARY KEY, up INTEGER REFERENCES t, n INTEGER)",
      "CREATE TABLE t (id INTEGER PRIMARY KEY, up INTEGER REFERENCES t, n BIGINT)",
    ),
    /main\.t copies every row \(a foreign key references the table itself\)/,
  );
});

test("a renamed table holding a foreign key is rebuilt under its new name, never renamed", () => {
  const plan = planOf(
    "CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE c (id INTEGER, p INTEGER REFERENCES p)",
    "CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE d (id INTEGER, p INTEGER REFERENCES p, n INTEGER NOT NULL)",
    { "main.c": { action: "rename", target: "d" } },
  );
  assert.deepEqual(statements(Effect.runSync(encodeMigration(plan))), [
    `CREATE TEMPORARY TABLE "__uncutsql_copy_1" AS SELECT id, p FROM main.c`,
    "DROP TABLE main.c",
    "CREATE TABLE main.d (\n  id INTEGER,\n  p INTEGER,\n  n INTEGER NOT NULL,\n  FOREIGN KEY (p) REFERENCES main.p (id)\n)",
    `INSERT INTO main.d (id, p) SELECT id, p FROM temp."__uncutsql_copy_1"`,
    `DROP TABLE temp."__uncutsql_copy_1"`,
  ]);
  assert.deepEqual(
    plan.warnings.map((item) => [item.code, item.table.name, item.column]),
    [
      ["TableRebuilt", "d", undefined],
      ["RowsMayFail", "d", "n"],
    ],
  );
  assert.match(plan.warnings[0]!.message, /it is renamed while it holds a foreign key/);
  // Renaming the parent renames it in place, between dropping and creating its children.
  assert.deepEqual(
    statements(
      sqlOf(
        "CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE c (p INTEGER REFERENCES p)",
        "CREATE TABLE q (id INTEGER PRIMARY KEY); CREATE TABLE c (p INTEGER REFERENCES q)",
        { "main.p": { action: "rename", target: "q" } },
      ),
    ),
    [
      `CREATE TEMPORARY TABLE "__uncutsql_copy_1" AS SELECT p FROM main.c`,
      "DROP TABLE main.c",
      "ALTER TABLE main.p RENAME TO q",
      "CREATE TABLE main.c (\n  p INTEGER,\n  FOREIGN KEY (p) REFERENCES main.q (id)\n)",
      `INSERT INTO main.c (p) SELECT p FROM temp."__uncutsql_copy_1"`,
      `DROP TABLE temp."__uncutsql_copy_1"`,
    ],
  );
});

test("a rebuild copies neither removed nor generated columns, and casts retyped ones", () => {
  assert.deepEqual(
    statements(
      sqlOf(
        "CREATE TABLE t (a INTEGER, gone INTEGER, g INTEGER GENERATED ALWAYS AS (a + 1), b INTEGER UNIQUE)",
        "CREATE TABLE t (b BIGINT UNIQUE, a INTEGER, g INTEGER GENERATED ALWAYS AS (a + 2), c INTEGER DEFAULT 0)",
        { "main.t.gone": { action: "drop" } },
      ),
    ),
    [
      `CREATE TEMPORARY TABLE "__uncutsql_copy_1" AS SELECT a, b FROM main.t`,
      "DROP TABLE main.t",
      "CREATE TABLE main.t (\n  b BIGINT,\n  a INTEGER,\n  g INTEGER GENERATED ALWAYS AS (a + 2) VIRTUAL,\n  c INTEGER DEFAULT 0,\n  UNIQUE (b)\n)",
      `INSERT INTO main.t (b, a) SELECT CAST(b AS BIGINT), a FROM temp."__uncutsql_copy_1"`,
      `DROP TABLE temp."__uncutsql_copy_1"`,
    ],
  );
});

// ---------------------------------------------------------------------------
// The script (Decision 3).

test("an empty plan encodes to an empty script", () => {
  const text = "CREATE TABLE t (a INTEGER); CREATE VIEW v AS SELECT a FROM t";
  assert.deepEqual(planOf(text, text), { statements: [], warnings: [] });
  assert.equal(sqlOf(text, text), "");
});

test("warnings come first, then BEGIN, one statement per line and COMMIT", () => {
  const sql = sqlOf("CREATE TABLE audit (id INTEGER)", "CREATE TABLE kept (id INTEGER)", {
    "main.audit": { action: "drop" },
  });
  assert.equal(
    sql,
    [
      "-- WARNING: Dropping table main.audit removes all its data.",
      "BEGIN;",
      "DROP TABLE main.audit;",
      "CREATE TABLE main.kept (\n  id INTEGER\n);",
      "COMMIT;",
    ].join("\n"),
  );
});

test("the encoder writes every statement kind, qualified, with the name and string codecs", () => {
  const table = { name: "My Table", schema: "app" };
  const plan: MigrationPlan = {
    statements: [
      { _tag: "Guard", message: "drop_if_empty: app.My Table contains data", table },
      {
        _tag: "Guard",
        column: "note",
        message: "drop_if_empty: it's app.My Table.note",
        table,
      },
      {
        _tag: "CreateSchema",
        definition: { _tag: "CreateSchema", ifNotExists: true, name: "app" },
      },
      { _tag: "DropView", view: { name: "v", schema: "main" } },
      { _tag: "DropIndex", name: "select", schema: "app" },
      { _tag: "CopyOut", columns: ["id", "note"], copy: "__uncutsql_copy_1", table },
      { _tag: "DropTable", table },
      { _tag: "RenameTable", table: { name: "t" }, target: "u" },
      {
        _tag: "AlterTable",
        action: {
          _tag: "AddColumn",
          column: {
            _tag: "ColumnDefinition",
            attributes: [{ _tag: "NotNull" }],
            name: "n",
            type: { name: "integer" },
          },
        },
        table,
      },
      { _tag: "AlterTable", action: { _tag: "DropColumn", column: "n" }, table },
      {
        _tag: "AlterTable",
        action: { _tag: "RenameColumn", column: "a", target: "b" },
        table,
      },
      {
        _tag: "AlterTable",
        action: { _tag: "SetDataType", column: "b", type: { name: "bigint" } },
        table,
      },
      {
        _tag: "AlterTable",
        action: { _tag: "SetDefault", column: "b", value: { _tag: "StringLiteral", value: "x" } },
        table,
      },
      { _tag: "AlterTable", action: { _tag: "DropDefault", column: "b" }, table },
      { _tag: "AlterTable", action: { _tag: "SetNotNull", column: "b" }, table },
      { _tag: "AlterTable", action: { _tag: "DropNotNull", column: "b" }, table },
      { _tag: "AlterTable", action: { _tag: "AddPrimaryKey", columns: ["id"] }, table },
      { _tag: "AlterTable", action: { _tag: "AddUnique", columns: ["b", "id"] }, table },
      {
        _tag: "CopyIn",
        columns: ["id", "note"],
        copy: "__uncutsql_copy_1",
        table,
        values: [
          { _tag: "ColumnReference", path: ["id"] },
          {
            _tag: "CastExpression",
            expression: { _tag: "ColumnReference", path: ["note"] },
            syntax: "CAST",
            type: { name: "varchar" },
          },
        ],
      },
      { _tag: "DropCopy", copy: "__uncutsql_copy_1" },
    ],
    warnings: [{ code: "TableRebuilt", message: "Rebuilding\napp.My Table.", table }],
  };
  assert.equal(
    Effect.runSync(encodeMigration(plan)),
    [
      "-- WARNING: Rebuilding app.My Table.",
      "BEGIN;",
      `SELECT error('drop_if_empty: app.My Table contains data') FROM app."My Table" LIMIT 1;`,
      `SELECT error('drop_if_empty: it''s app.My Table.note') FROM app."My Table" WHERE note IS NOT NULL LIMIT 1;`,
      "CREATE SCHEMA app;",
      "DROP VIEW main.v;",
      `DROP INDEX app."select";`,
      `CREATE TEMPORARY TABLE "__uncutsql_copy_1" AS SELECT id, note FROM app."My Table";`,
      `DROP TABLE app."My Table";`,
      "ALTER TABLE main.t RENAME TO u;",
      `ALTER TABLE app."My Table" ADD COLUMN n INTEGER NOT NULL;`,
      `ALTER TABLE app."My Table" DROP COLUMN n;`,
      `ALTER TABLE app."My Table" RENAME COLUMN a TO b;`,
      `ALTER TABLE app."My Table" ALTER COLUMN b SET DATA TYPE BIGINT;`,
      `ALTER TABLE app."My Table" ALTER COLUMN b SET DEFAULT 'x';`,
      `ALTER TABLE app."My Table" ALTER COLUMN b DROP DEFAULT;`,
      `ALTER TABLE app."My Table" ALTER COLUMN b SET NOT NULL;`,
      `ALTER TABLE app."My Table" ALTER COLUMN b DROP NOT NULL;`,
      `ALTER TABLE app."My Table" ADD PRIMARY KEY (id);`,
      `ALTER TABLE app."My Table" ADD UNIQUE (b, id);`,
      `INSERT INTO app."My Table" (id, note) SELECT id, CAST(note AS VARCHAR) FROM temp."__uncutsql_copy_1";`,
      `DROP TABLE temp."__uncutsql_copy_1";`,
      "COMMIT;",
    ].join("\n"),
  );
});

test("scripts of the valid fixtures contain no forbidden statement or quoting form", () => {
  const forbidden =
    /^(SET|RESET|PRAGMA|ATTACH|DETACH|USE|INSTALL|LOAD|COPY|EXPORT|IMPORT|CHECKPOINT|CALL)\b/i;
  const valid = new URL("./fixtures/schema/valid/", import.meta.url);
  const empty = modelOf("");
  for (const file of globSync("*.sql", { cwd: valid })) {
    const model = modelOf(readFileSync(new URL(file, valid), "utf8"));
    for (const [before, after] of [
      [empty, model],
      [model, empty],
    ] as const) {
      const sql = Effect.runSync(
        Effect.flatMap(lowerMigration(upMigration(before, after), before, after), encodeMigration),
      );
      for (const statement of statements(sql)) {
        assert.doesNotMatch(statement, forbidden, `${file}: ${statement}`);
        assert.doesNotMatch(statement, /\/\*|`|\$\$|\be'/i, `${file}: ${statement}`);
        assert.doesNotMatch(statement, /\bIF NOT EXISTS\b|\bCASCADE\b|\bCONSTRAINT\b/, file);
      }
    }
  }
});
