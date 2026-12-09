// MariaDB's lowering (ADR 0012 slice 7): MySQL's lowering under MariaDB's profile. The scripts
// below are the forms the native pair cases run against 12.3.4.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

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
