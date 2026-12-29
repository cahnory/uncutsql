// Type changes of ADR 0065 Decision 6: classification, refusals, the guards of a script and
// their recognition in flows. Their native checks are `native/type-changes.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema, TypeChange } from "@uncutsql/core";

import { dialect, grammar, lowerMigration, MigrationPlanError, schema } from "../src/index.ts";
import { typeChange } from "../src/migration/type-change.ts";
import { trivia } from "../src/tokens.ts";
import { migrationScript, modelOf, scriptStatements, upMigration } from "./native/migrations.ts";
import type { Resolutions } from "./native/migrations.ts";

const changeOf = (before: DatabaseSchema, after: DatabaseSchema, column = 0): TypeChange => ({
  after: {
    column: after.tables.at(-1)!.columns[column]!,
    schema: after,
    table: after.tables.at(-1)!,
  },
  before: {
    column: before.tables.at(-1)!.columns[column]!,
    schema: before,
    table: before.tables.at(-1)!,
  },
});

const classify = (from: string, to: string) =>
  typeChange.classify(
    changeOf(modelOf(`CREATE TABLE t (c ${from})`), modelOf(`CREATE TABLE t (c ${to})`)),
  );

test("mysql: the classification of type changes", () => {
  for (const [from, to, expected] of [
    ["INT", "BIGINT", "lossless"],
    ["BIGINT", "INT", "may_fail"],
    ["INT", "INT UNSIGNED", "may_fail"],
    ["BOOLEAN", "TINYINT", "lossless"],
    ["INT", "DECIMAL(10, 0)", "lossless"],
    ["INT", "DECIMAL(5, 0)", "may_fail"],
    ["DECIMAL(5, 2)", "INT", "may_lose"],
    ["DECIMAL(20, 2)", "INT", "both"],
    ["DECIMAL(5, 2)", "DECIMAL(5, 3)", "may_fail"],
    ["DECIMAL(5, 2)", "DOUBLE", "lossless"],
    ["DECIMAL(20, 2)", "DOUBLE", "may_lose"],
    ["INT", "FLOAT", "may_lose"],
    ["INT", "DOUBLE", "lossless"],
    ["BIGINT", "DOUBLE", "may_lose"],
    ["DOUBLE", "INT", "both"],
    ["DOUBLE", "FLOAT", "both"],
    ["FLOAT", "DOUBLE", "lossless"],
    ["VARCHAR(5)", "VARCHAR(9)", "lossless"],
    ["VARCHAR(5) COLLATE utf8mb4_bin", "VARCHAR(5) COLLATE utf8mb4_0900_ai_ci", "lossless"],
    ["TEXT CHARACTER SET ascii", "TEXT CHARACTER SET utf8mb4", "lossless"],
    // Refused: no predicates yet, or a conversion that reads the session.
    ["TEXT CHARACTER SET latin1", "TEXT CHARACTER SET utf8mb4", undefined],
    ["VARCHAR(9)", "VARCHAR(5)", undefined],
    ["INT", "VARCHAR(20)", undefined],
    ["TIMESTAMP", "DATETIME", undefined],
    ["DATETIME", "TIMESTAMP", undefined],
    ["TIME", "DATETIME", undefined],
    ["INT", "INT", undefined],
    ["INT", "BIGINT GENERATED ALWAYS AS (1) STORED", undefined],
  ] as const) {
    assert.equal(classify(from, to), expected, `${from} → ${to}`);
  }
});

const refusalsOf = (beforeSql: string, afterSql: string) => {
  const before = modelOf(beforeSql);
  const after = modelOf(afterSql);
  const result = Effect.runSync(
    Effect.result(lowerMigration(upMigration(before, after), before, after)),
  );
  assert.ok(Result.isFailure(result) && result.failure instanceof MigrationPlanError, afterSql);
  return result.failure.diagnostics.map(({ code, message }) => `${code}: ${message}`);
};

test("mysql: refused changes name the restriction and the remedy", () => {
  const remedy =
    "add a column of the new type, fill it with an authored UPDATE in a draft, then drop the old one";
  assert.deepEqual(
    refusalsOf(
      "CREATE TABLE t (id BIGINT AUTO_INCREMENT PRIMARY KEY)",
      "CREATE TABLE t (id INT AUTO_INCREMENT PRIMARY KEY)",
    ),
    [
      `UnsupportedTypeChange: Column id of t: changing BIGINT to INT is not supported, because MySQL accepts no CHECK constraint on an AUTO_INCREMENT column (error 3818), so no guard can protect the conversion; ${remedy}`,
    ],
  );
  for (const action of ["ON DELETE SET NULL", "ON UPDATE CASCADE", "ON UPDATE SET NULL"]) {
    const tables = (type: string) =>
      `CREATE TABLE p (id ${type} PRIMARY KEY); CREATE TABLE c (p ${type}, FOREIGN KEY (p) REFERENCES p (id) ${action})`;
    const refusals = refusalsOf(tables("BIGINT"), tables("INT"));
    assert.ok(
      refusals.some((item) => item.includes(`foreign-key column with ${action} (error 3823)`)),
      refusals.join("\n"),
    );
  }
  assert.deepEqual(refusalsOf("CREATE TABLE t (a TIMESTAMP NULL)", "CREATE TABLE t (a DATETIME)"), [
    `UnsupportedTypeChange: Column a of t: changing TIMESTAMP to DATETIME is not supported, because the result depends on the session time_zone or the current date; ${remedy}, converting with CONVERT_TZ`,
  ]);
  assert.deepEqual(refusalsOf("CREATE TABLE t (a INT)", "CREATE TABLE t (a VARCHAR(20))"), [
    `UnsupportedTypeChange: Column a of t: changing INT to VARCHAR(20) is not supported yet; ${remedy}`,
  ]);
  assert.match(
    refusalsOf("CREATE TABLE t (a BIGINT)", "CREATE TABLE t (a INT)")[0]!,
    /^UnresolvedTypeChange: Column a of t: cannot change BIGINT to INT without a type-change decision/,
  );
  // A lossless change stays allowed on a column that refuses the guard.
  assert.deepEqual(
    scriptStatements(
      migrationScript(
        modelOf("CREATE TABLE t (id INT AUTO_INCREMENT PRIMARY KEY)"),
        modelOf("CREATE TABLE t (id BIGINT AUTO_INCREMENT PRIMARY KEY)"),
      ),
    ),
    ["ALTER TABLE t MODIFY COLUMN id BIGINT NOT NULL AUTO_INCREMENT"],
  );
  assert.match(
    typeChange.validateFallback(
      changeOf(modelOf("CREATE TABLE t (a BIGINT)"), modelOf("CREATE TABLE t (a INT)")),
      0,
    )!,
    /not supported yet/,
  );
});

const before = "CREATE TABLE a (n BIGINT, d DOUBLE, drop_me INT)";
const after = "CREATE TABLE b (m INT, d FLOAT)";
const resolutions: Resolutions = {
  a: { action: "rename", target: "b" },
  "a.d:failure": { action: "accept_failure" },
  "a.d:loss": { action: "guard" },
  "a.drop_me": { action: "drop" },
  "a.n": { action: "rename", target: "m" },
  "a.n:failure": { action: "accept_failure" },
};

test("mysql: guards are numbered in one sequence on the before names and dropped by the retype", () => {
  const script = migrationScript(modelOf(before), modelOf(after), resolutions);
  assert.deepEqual(scriptStatements(script), [
    "ALTER TABLE a ADD CONSTRAINT __uncutsql_guard_1 CHECK (n >= -2147483648 AND n <= 2147483647)",
    "ALTER TABLE a ADD CONSTRAINT __uncutsql_guard_2 CHECK (d >= -3.4028234663852886e38 AND d <= 3.4028234663852886e38)",
    "ALTER TABLE a ADD CONSTRAINT __uncutsql_guard_3 CHECK ((CASE WHEN d >= -3.4028234663852886e38 AND d <= 3.4028234663852886e38 THEN CAST(CAST(d AS FLOAT) AS DOUBLE) = d ELSE TRUE END) IS NOT FALSE)",
    "RENAME TABLE a TO b",
    "ALTER TABLE b DROP CHECK __uncutsql_guard_1, DROP CHECK __uncutsql_guard_2, DROP CHECK __uncutsql_guard_3, DROP COLUMN drop_me, CHANGE COLUMN n m INT, MODIFY COLUMN d FLOAT",
  ]);
  assert.ok(!script.includes("WARNING: Changing the type"), script);
  // Every line parses back to the statement that encodes it.
  for (const line of scriptStatements(script)) {
    const statements = Effect.runSync(document(schema, trivia).decode(`${line};`));
    assert.equal(Effect.runSync(grammar.statement.encode(statements[0]!)), line);
  }
  // Accepting the loss adds no loss guard.
  const accepted = migrationScript(modelOf(before), modelOf(after), {
    ...resolutions,
    "a.d:loss": { action: "accept_loss" },
  });
  assert.ok(!accepted.includes("CASE WHEN"), accepted);
});

const flowsOf = (source: string) =>
  Effect.runSync(
    dialect.toDataFlow!(Effect.runSync(document(schema, trivia).decode(source)), undefined),
  );

test("mysql: a generated type-change guard is plumbing and its retype is classified", () => {
  const script = migrationScript(modelOf(before), modelOf(after), resolutions);
  const flows = flowsOf(`${before};\n${script}`);
  const guards = flows.flatMap((flow) => (flow._tag === "DataFlow" ? [flow.guard] : []));
  const table = { name: "a" };
  assert.deepEqual(guards, [
    { column: "n", kind: "type_change", table },
    { column: "d", kind: "type_change", table },
    { column: "d", kind: "type_change", table },
  ]);
  const last = flows.at(-1)!;
  assert.ok(last._tag === "StructureFlow");
  assert.deepEqual(
    last.steps.flatMap((step) => (step._tag === "ColumnConverted" ? [step.classification] : [])),
    ["may_fail", "both"],
  );
  // The replay reaches the after model.
  const replayed = Effect.runSync(
    dialect.toDatabaseSchema(
      Effect.runSync(document(schema, trivia).decode(`${before};\n${script}`)),
    ),
  );
  assert.deepEqual(replayed.tables[0]!.columns, modelOf(after).tables[0]!.columns);
});

test("mysql: an edited predicate, or one no retype drops, is not a guard", () => {
  const script = migrationScript(
    modelOf("CREATE TABLE t (a BIGINT)"),
    modelOf("CREATE TABLE t (a INT)"),
    { "t.a:failure": { action: "accept_failure" } },
  );
  for (const edited of [
    script.replace("<= 2147483647", "<= 100"),
    scriptStatements(script)[0]!,
    script.replace("MODIFY COLUMN a INT", "MODIFY COLUMN a SMALLINT"),
  ]) {
    const flows = flowsOf(`CREATE TABLE t (a BIGINT);\n${edited};`);
    assert.ok(
      flows.every((flow) => flow._tag !== "DataFlow" || flow.guard === undefined),
      edited,
    );
  }
});
