// MariaDB's lowering (ADR 0012 slice 7): MySQL's lowering under MariaDB's profile. The scripts
// below are the forms the native pair cases run against 12.3.4.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseSchema, SchemaValue } from "@uncutsql/core";
import { MigrationPlanError } from "@uncutsql/mysql";

import { canonicalDatabaseSchema, encodeMigration, lowerMigration } from "../src/index.ts";
import { mariadbScriptHeader } from "../src/lowering.ts";
import { migrationScript, modelOf, upMigration } from "./native/migrations.ts";
import type { Resolutions } from "./native/migrations.ts";

const script = (before: string, after: string, resolutions?: Resolutions): readonly string[] =>
  migrationScript(modelOf(before), modelOf(after), resolutions)
    .split("\n")
    .filter((line) => line !== "");

test("every nonempty script starts with MariaDB's header; an empty plan is empty", () => {
  assert.deepEqual(script("", "CREATE TABLE t (a INT)"), [
    mariadbScriptHeader,
    "CREATE TABLE t (a INT);",
  ]);
  assert.equal(
    migrationScript(modelOf("CREATE TABLE t (a INT)"), modelOf("CREATE TABLE t (a INT)")),
    "",
  );
  assert.match(mariadbScriptHeader, /^-- MariaDB commits each statement/);
});

test("CREATE TABLE names every CHECK and foreign key with MariaDB's derived names", () => {
  assert.deepEqual(
    script(
      "CREATE TABLE p (id INT PRIMARY KEY)",
      `CREATE TABLE p (id INT PRIMARY KEY);
        CREATE TABLE t (a INT CHECK (a > 0), b INT, CHECK (a < b), FOREIGN KEY fx (a)
          REFERENCES p (id), FOREIGN KEY (b) REFERENCES p (id))`,
    ).slice(1),
    [
      "CREATE TABLE t (a INT, b INT, INDEX fx (a), INDEX b (b), CONSTRAINT a CHECK (a > 0), CONSTRAINT CONSTRAINT_1 CHECK (a < b), CONSTRAINT fx FOREIGN KEY (a) REFERENCES p (id), CONSTRAINT `1` FOREIGN KEY (b) REFERENCES p (id));",
    ],
  );
});

test("RENAME TABLE keeps every constraint name, so nothing is recreated (P14)", () => {
  const table = (name: string) =>
    `CREATE TABLE p (id INT PRIMARY KEY);
    CREATE TABLE ${name} (a INT CHECK (a > 0), CONSTRAINT ch_chk_1 CHECK (a < 9),
      FOREIGN KEY (a) REFERENCES p (id))`;
  assert.deepEqual(script(table("ch"), table("cr"), { ch: { action: "rename", target: "cr" } }), [
    mariadbScriptHeader,
    "RENAME TABLE ch TO cr;",
  ]);
});

test("several tables are dropped one DROP TABLE at a time, children first (P16)", () => {
  assert.deepEqual(
    script(
      `CREATE TABLE p (id INT PRIMARY KEY);
        CREATE TABLE c (p_id INT, FOREIGN KEY (p_id) REFERENCES p (id)); CREATE TABLE k (id INT)`,
      "CREATE TABLE k (id INT)",
    ).filter((line) => line.startsWith("DROP")),
    ["DROP TABLE c;", "DROP TABLE p;"],
  );
});

const plain = "CREATE TABLE g (x INT, v INT)";
const stored = "CREATE TABLE g (x INT, v INT AS (x + 1) STORED)";
const virtual = "CREATE TABLE g (x INT, v INT AS (x + 1) VIRTUAL)";

test("STORED ↔ plain conversions are lowered in place (P11)", () => {
  assert.deepEqual(script(stored, plain).slice(1), ["ALTER TABLE g MODIFY COLUMN v INT;"]);
  assert.deepEqual(script(plain, stored).slice(1), [
    "ALTER TABLE g MODIFY COLUMN v INT GENERATED ALWAYS AS (x + 1) STORED;",
  ]);
});

test("VIRTUAL ↔ STORED and VIRTUAL ↔ plain are refused with an actionable diagnostic (P11)", () => {
  for (const [before, after] of [
    [virtual, stored],
    [stored, virtual],
    [virtual, plain],
    [plain, virtual],
  ] as const) {
    const result = Effect.runSync(
      Effect.result(
        lowerMigration(
          upMigration(modelOf(before), modelOf(after)),
          modelOf(before),
          modelOf(after),
        ),
      ),
    );
    assert.ok(Result.isFailure(result), `${before} → ${after}`);
    assert.ok(result.failure instanceof MigrationPlanError);
    assert.deepEqual(
      result.failure.diagnostics.map((item) => item.code),
      ["UnsupportedGeneratedChange"],
    );
    assert.match(result.failure.diagnostics[0]!.message, /drop the column and add a new one/);
  }
});

test("removing a CHECK drops it with DROP CONSTRAINT, which MariaDB reads", () => {
  assert.deepEqual(
    script(
      "CREATE TABLE t (a INT, CHECK (a > 0), CHECK (a < 9))",
      "CREATE TABLE t (a INT, CHECK (a > 0))",
    ).slice(1),
    ["ALTER TABLE t DROP CONSTRAINT CONSTRAINT_2;"],
  );
  assert.deepEqual(
    script(
      "CREATE TABLE t (a INT, CONSTRAINT named CHECK (a > 0))",
      "CREATE TABLE t (a INT)",
    ).slice(1),
    ["ALTER TABLE t DROP CONSTRAINT named;"],
  );
});

test("the canonical form names checks and foreign keys with MariaDB's rules", () => {
  const model = modelOf(`CREATE TABLE p (id INT PRIMARY KEY);
    CREATE TABLE t (a INT CHECK (a > 0), b INT, CHECK (a < b), FOREIGN KEY (b) REFERENCES p (id))`);
  const defaults = {
    connection: { charset: "utf8mb4", collation: "utf8mb4_uca1400_ai_ci" },
    server: { charset: "utf8mb4", collation: "utf8mb4_uca1400_ai_ci" },
  };
  const table = Effect.runSync(canonicalDatabaseSchema(model, defaults)).tables.find(
    (item) => item.name === "t",
  )!;
  assert.deepEqual(table.constraints.map((item) => item.properties["name"]).toSorted(), [
    "1",
    "CONSTRAINT_1",
    "a",
  ]);
  assert.equal(typeof encodeMigration, "function");
});

// MYF-03 review blocker: the foreign-key type rule is profile-specific. MySQL's native alignment
// of 2026-12-24 (DECIMAL precision/scale/unsigned and INT display width ignored) must not leak
// through the shared lowering into MariaDB, whose own server behavior is not yet proven and
// approved. These regressions pin MariaDB's exact previous comparison — numeric name, unsigned,
// precision and scale all compared — and its diagnostic/error precedence.

const fkPair = (parent: string, child: string) =>
  `CREATE TABLE p (id ${parent} PRIMARY KEY); CREATE TABLE c (p_id ${child}, FOREIGN KEY (p_id) REFERENCES p (id))`;

const lowerModel = (model: DatabaseSchema) =>
  Effect.runSync(Effect.result(lowerMigration({ procedures: [] }, model, model)));

test("MariaDB keeps the historic numeric comparison for managed foreign keys (MYF-03 review)", () => {
  // Refused, exactly as before the profile threading: precision, scale, signedness, size, family
  // and declared charset pairs all compare.
  for (const [parent, child] of [
    ["DECIMAL(10,2)", "DECIMAL(12,2)"],
    ["DECIMAL(10,3)", "DECIMAL(10,2)"],
    ["INT", "INT UNSIGNED"],
    ["INT", "BIGINT"],
    ["INT", "DECIMAL(10,2)"],
    ["VARCHAR(5) CHARACTER SET latin1", "VARCHAR(5) CHARACTER SET ascii"],
    [
      "VARCHAR(5) CHARACTER SET latin1 COLLATE latin1_bin",
      "VARCHAR(5) CHARACTER SET latin1 COLLATE latin1_swedish_ci",
    ],
  ] as const) {
    const result = lowerModel(modelOf(fkPair(parent, child)));
    assert.ok(Result.isFailure(result), `${parent} / ${child}: accepted`);
    assert.ok(
      result.failure instanceof MigrationPlanError,
      `${parent} / ${child}: ${result.failure.constructor.name}`,
    );
    assert.deepEqual(
      result.failure.diagnostics.map(({ code }) => code),
      ["IncompatibleForeignKey"],
      `${parent} / ${child}`,
    );
  }
  // The reviewer's reproduction: retyping the child's DECIMAL precision refuses the migration
  // instead of emitting an ALTER.
  const before = modelOf(fkPair("DECIMAL(10,2)", "DECIMAL(10,2)"));
  const after = modelOf(fkPair("DECIMAL(10,2)", "DECIMAL(12,2)"));
  const retype = Effect.runSync(
    Effect.result(lowerMigration(upMigration(before, after), before, after)),
  );
  assert.ok(Result.isFailure(retype) && retype.failure instanceof MigrationPlanError);
  assert.deepEqual(
    retype.failure.diagnostics.map(({ code }) => code),
    ["IncompatibleForeignKey"],
  );
  // Compatible controls: identical types and string lengths alone still lower.
  for (const [parent, child] of [
    ["INT", "INT"],
    ["DECIMAL(10,2)", "DECIMAL(10,2)"],
    ["VARCHAR(5)", "VARCHAR(9)"],
    // A charset declared on one side only is not compared.
    ["VARCHAR(5) CHARACTER SET latin1", "VARCHAR(5)"],
  ] as const) {
    const result = lowerModel(modelOf(fkPair(parent, child)));
    assert.ok(
      Result.isSuccess(result),
      `${parent} / ${child}: ${Result.isFailure(result) ? result.failure.message : ""}`,
    );
  }
});

test("MariaDB's historic rule refuses JSON-only shapes before writer validation (MYF-03 review)", () => {
  // UNSIGNED on DECIMAL and INT(n) display width are refused by the grammar, so these shapes
  // arrive only as JSON-restored models. The historic rule compares unsigned and precision, so
  // the IncompatibleForeignKey plan diagnostic fires BEFORE the writer refuses a non-canonical
  // shape — the previous diagnostic/error precedence, not the MySQL-native ignore.
  const base = modelOf(fkPair("INT", "INT"));
  const withTypes = (parent: SchemaValue, child: SchemaValue): DatabaseSchema => ({
    ...base,
    tables: base.tables.map((table) => ({
      ...table,
      columns: table.columns.map((column) => ({
        ...column,
        dataType: table.name === "c" ? child : parent,
      })),
    })),
  });
  for (const [label, parent, child] of [
    [
      "decimal unsigned",
      { name: "decimal", precision: 10, scale: 2 },
      { name: "decimal", precision: 10, scale: 2, unsigned: true },
    ],
    [
      "decimal unsigned, reverse",
      { name: "decimal", precision: 10, scale: 2, unsigned: true },
      { name: "decimal", precision: 10, scale: 2 },
    ],
    ["int display width", { name: "int", precision: 5 }, { name: "int", precision: 10 }],
    [
      "decimal precision",
      { name: "decimal", precision: 10, scale: 2 },
      { name: "decimal", precision: 12, scale: 2 },
    ],
  ] as const) {
    const result = lowerModel(withTypes(parent, child));
    assert.ok(Result.isFailure(result), `${label}: accepted`);
    assert.ok(
      result.failure instanceof MigrationPlanError,
      `${label}: ${result.failure.constructor.name} — the plan diagnostic must precede writer validation`,
    );
    assert.deepEqual(
      result.failure.diagnostics.map(({ code }) => code),
      ["IncompatibleForeignKey"],
      label,
    );
  }
});

test("the closed-profile external refusal is byte-unchanged by the profile threading (MYF-03 review)", () => {
  const external: DatabaseSchema = {
    externals: {
      tables: [
        {
          columns: [{ constraints: [], dataType: { name: "int" }, key: "id", name: "id" }],
          constraints: [{ kind: "PrimaryKey", properties: { columns: ["id"] } }],
          identity: { name: "users", schema: "auth" },
          name: "users",
          options: {},
        },
      ],
    },
    namespaces: [],
    tables: [],
  };
  const result = lowerModel(external);
  assert.ok(Result.isFailure(result) && result.failure instanceof MigrationPlanError);
  assert.deepEqual(
    result.failure.diagnostics.map(({ code }) => code),
    ["UnsupportedExternal"],
  );
  assert.equal(
    result.failure.diagnostics[0]!.message,
    "External table auth.users cannot be written: the MariaDB subset has no external objects yet; remove the external declaration",
  );
});
