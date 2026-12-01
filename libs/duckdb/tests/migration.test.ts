// Lowering and encoding of ADR 0014 (Decisions 1 to 3): one `unsupported/<case>` fixture per
// diagnostic code, the order of each phase, each row of the in-place table, index restoration, the
// empty plan, warnings and the envelope. Native execution of the same code lives in
// `tests/native/migrations.ts`.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { EncodeError } from "@uncutsql/codec";
import type { DatabaseMigration, DatabaseSchema } from "@uncutsql/core";

import { encodeMigration, lowerMigration, MigrationPlanError } from "../src/index.ts";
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
  UnsupportedAlteration: true,
  UnsupportedNamespace: true,
  UnsupportedNamespaceChange: true,
  UnsupportedTableOption: true,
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

test("drop guards give the temporary UnsupportedAlteration", () => {
  const before = modelOf("CREATE TABLE audit (id INTEGER)");
  const after = modelOf("");
  const result = lower(
    upMigration(before, after, { "main.audit": { action: "drop_if_empty" } }),
    before,
    after,
  );
  assert.ok(Result.isFailure(result) && result.failure instanceof MigrationPlanError);
  assert.deepEqual(
    result.failure.diagnostics.map((item) => item.code),
    ["UnsupportedAlteration"],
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
// Ordering (Decision 2) for whole objects. Phases 4, 7 and 8 are covered with alterations below;
// phases 1, 5 and 10 have no statement until rebuilds and guards exist.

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
// In-place alterations (Decision 1): each row stays in place, or would need a rebuild and gives
// the temporary UnsupportedAlteration.

/** The message of the single UnsupportedAlteration that lowering gives. */
const refusal = (beforeSql: string, afterSql: string, resolutions?: Resolutions): string => {
  const before = modelOf(beforeSql);
  const after = modelOf(afterSql);
  const result = lower(upMigration(before, after, resolutions), before, after);
  assert.ok(Result.isFailure(result), "lowers in place");
  assert.ok(result.failure instanceof MigrationPlanError, result.failure.message);
  assert.deepEqual(
    result.failure.diagnostics.map((item) => item.code),
    ["UnsupportedAlteration"],
  );
  return result.failure.message;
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
    refusal("CREATE TABLE t (a INTEGER)", "CREATE TABLE t (b INTEGER, a INTEGER)"),
    /column b is not added after every existing column/,
  );
  assert.match(
    refusal("CREATE TABLE t (a INTEGER)", "CREATE TABLE t (a INTEGER, b INTEGER PRIMARY KEY)"),
    /column b is added in a primary key/,
  );
  assert.match(
    refusal("CREATE TABLE t (a INTEGER)", "CREATE TABLE t (a INTEGER, b INTEGER CHECK (b > 0))"),
    /column b is added in a primary key, foreign key or CHECK/,
  );
  assert.match(
    refusal(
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
    assert.match(refusal(before, after, drop("b")), /column b is removed while/, before);
  }
  assert.match(
    refusal(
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
    refusal(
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
    assert.match(refusal(before, after), /column a changes type while/, before);
  }
  assert.match(
    refusal(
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
    refusal("CREATE TABLE t (a INTEGER PRIMARY KEY)", "CREATE TABLE t (a INTEGER)"),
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
    assert.ok(refusal(before, after).includes(reason), `${after}: ${reason}`);
  }
});

test("generation and column order changes need a rebuild", () => {
  assert.match(
    refusal(
      "CREATE TABLE t (a INTEGER, g INTEGER GENERATED ALWAYS AS (a + 1))",
      "CREATE TABLE t (a INTEGER, g INTEGER GENERATED ALWAYS AS (a + 2))",
    ),
    /column g changes its generation/,
  );
  assert.match(
    refusal("CREATE TABLE t (a INTEGER, b INTEGER)", "CREATE TABLE t (b INTEGER, a INTEGER)"),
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
    refusal(
      "CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE c (p INTEGER REFERENCES p)",
      "CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE d (p INTEGER REFERENCES p)",
      { "main.c": { action: "rename", target: "d" } },
    ),
    /renamed while it holds a foreign key/,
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
  assert.match(
    refusal(
      `CREATE TABLE p (id INTEGER PRIMARY KEY, a INTEGER); ${parent}`,
      `CREATE TABLE p (id INTEGER PRIMARY KEY, a BIGINT); ${parent}`,
    ),
    /a foreign key of c references it/,
  );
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
