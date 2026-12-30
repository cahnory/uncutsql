// Type changes of ADR 0065 Decision 6: classification, refusals, the guards of a script and
// their recognition in flows. Their native checks are `native/type-changes.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import { checkDataFlows, classifyFlows } from "@uncutsql/core";
import type { DatabaseSchema, MigrationDecision, TypeChange } from "@uncutsql/core";

import { typeNames } from "../src/codecs/type-name.ts";
import { dialect, grammar, lowerMigration, MigrationPlanError, schema } from "../src/index.ts";
import { typeChange, typeChangeRefusal, typeConversion } from "../src/migration/type-change.ts";
import { trivia } from "../src/tokens.ts";
import {
  answeredDecisions,
  migrationScript,
  modelOf,
  scriptStatements,
  upMigration,
} from "./native/migrations.ts";
import type { Resolutions } from "./native/migrations.ts";
import { modelledTypes } from "./native/type-changes.ts";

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
    ["VARCHAR(9)", "VARCHAR(5)", "may_fail"],
    ["CHAR(9)", "CHAR(5)", "may_fail"],
    ["CHAR(9)", "VARCHAR(9)", "lossless"],
    ["VARCHAR(9)", "CHAR(9)", "may_lose"],
    ["VARCHAR(9)", "CHAR(5)", "both"],
    ["VARCHAR(9)", "TINYTEXT", "lossless"],
    ["VARCHAR(100)", "TINYTEXT", "both"],
    ["TINYTEXT", "VARCHAR(255)", "lossless"],
    ["TINYTEXT", "VARCHAR(100)", "both"],
    ["TEXT", "TINYTEXT", "may_fail"],
    ["TINYTEXT", "TEXT", "lossless"],
    ["TEXT", "LONGTEXT CHARACTER SET utf8mb4", "lossless"],
    ["TINYTEXT CHARACTER SET latin1", "TINYTEXT CHARACTER SET utf8mb4", "may_fail"],
    ["TEXT CHARACTER SET latin1", "TEXT CHARACTER SET utf8mb4", "may_fail"],
    ["MEDIUMTEXT CHARACTER SET latin1", "MEDIUMTEXT CHARACTER SET utf8mb4", "may_fail"],
    ["TINYTEXT", "TINYTEXT CHARACTER SET utf8mb4", "may_fail"],
    ["TEXT", "TEXT CHARACTER SET utf8mb4", "may_fail"],
    ["MEDIUMTEXT", "MEDIUMTEXT CHARACTER SET utf8mb4", "may_fail"],
    ["LONGTEXT", "LONGTEXT CHARACTER SET utf8mb4", "lossless"],
    ["VARCHAR(100)", "VARCHAR(100) CHARACTER SET utf8mb4", "lossless"],
    ["TINYTEXT CHARACTER SET utf8mb3", "TINYTEXT CHARACTER SET utf8mb4", "lossless"],
    ["VARCHAR(9)", "VARCHAR(9) CHARACTER SET latin1", "may_fail"],
    ["VARCHAR(9) CHARACTER SET latin1", "VARCHAR(9) CHARACTER SET ascii", "may_fail"],
    ["ENUM('a','b')", "ENUM('b','a','c')", "lossless"],
    ["ENUM('a','b')", "ENUM('a')", "may_fail"],
    ["ENUM('a','b')", "ENUM('a','B')", "may_fail"],
    ["ENUM('é') CHARACTER SET latin1", "ENUM('é') CHARACTER SET utf8mb4", "lossless"],
    ["SET('a','b')", "SET('b','a','c')", "lossless"],
    ["SET('a','b')", "SET('a')", "may_fail"],
    ["ENUM('a','')", "SET('a')", "lossless"],
    ["ENUM('a','b')", "SET('a')", "may_fail"],
    ["SET('a','b')", "ENUM('a','b')", "may_fail"],
    ["VARCHAR(9)", "ENUM('a')", "may_fail"],
    ["TEXT", "SET('a','b')", "both"],
    ["ENUM('a','bcd')", "VARCHAR(3)", "lossless"],
    ["ENUM('a','bcd')", "CHAR(3)", "lossless"],
    ["ENUM('a','bcd')", "VARCHAR(2)", "may_fail"],
    ["ENUM('é')", "VARCHAR(3) CHARACTER SET ascii", "may_fail"],
    ["ENUM('é')", "VARCHAR(3) CHARACTER SET latin1", "lossless"],
    [
      "ENUM('éééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééé')",
      "TINYTEXT",
      "may_fail",
    ],
    ["SET('ab','cd')", "VARCHAR(5)", "lossless"],
    ["SET('ab','cd')", "VARCHAR(4)", "may_fail"],
    ["SET('a','é')", "TEXT CHARACTER SET ascii", "may_fail"],
    ["INT", "ENUM('1')", undefined],
    ["ENUM('1')", "INT", undefined],
    ["SET('1')", "BIGINT", undefined],
    ["ENUM('a')", "VARBINARY(9)", undefined],
    ["DATE", "DATETIME(6)", "lossless"],
    ["DATE", "TIME", "may_lose"],
    ["DATETIME", "DATE", "may_lose"],
    ["DATETIME(6)", "DATE", "both"],
    ["DATETIME(6)", "DATETIME(3)", "both"],
    ["DATETIME", "TIME", "may_lose"],
    ["TIME", "TIME(3)", "lossless"],
    ["TIME(3)", "TIME", "may_lose"],
    ["TIMESTAMP", "TIMESTAMP(6)", "lossless"],
    ["TIMESTAMP(6)", "TIMESTAMP", "may_lose"],
    ["DATE", "VARCHAR(10)", "lossless"],
    ["TIME", "CHAR(9)", "may_fail"],
    ["VARCHAR(30)", "DATE", "both"],
    ["YEAR", "SMALLINT", "lossless"],
    ["YEAR", "TINYINT", "may_fail"],
    ["TINYINT", "YEAR", "both"],
    ["VARCHAR(4)", "YEAR", "both"],
    ["BINARY(3)", "BINARY(5)", "may_lose"],
    ["BINARY(5)", "BINARY(3)", "both"],
    ["BINARY(3)", "VARBINARY(3)", "lossless"],
    ["BLOB", "LONGBLOB", "lossless"],
    ["LONGTEXT", "LONGBLOB", "lossless"],
    ["VARCHAR(9)", "VARBINARY(9)", "may_fail"],
    ["VARBINARY(9)", "VARCHAR(9) CHARACTER SET latin1", "lossless"],
    ["VARBINARY(9)", "CHAR(9) CHARACTER SET latin1", "may_lose"],
    ["VARBINARY(9)", "VARCHAR(9)", undefined],
    ["TEXT", "JSON", "both"],
    ["JSON", "LONGTEXT", "lossless"],
    ["JSON", "TEXT", "may_fail"],
    ["JSON", "INT", undefined],
    ["VARCHAR(9)", "INT", "both"],
    ["LONGTEXT", "BOOLEAN", "both"],
    ["TEXT", "DOUBLE", "both"],
    ["INT", "VARCHAR(11)", "lossless"],
    ["INT", "CHAR(10)", "may_fail"],
    ["INT UNSIGNED", "VARCHAR(10)", "lossless"],
    ["BOOLEAN", "VARCHAR(3)", "may_fail"],
    ["BIGINT", "TINYTEXT CHARACTER SET latin1", "lossless"],
    ["DECIMAL(5, 2)", "VARCHAR(7)", "lossless"],
    ["DECIMAL(3, 3)", "VARCHAR(5)", "may_fail"],
    ["FLOAT", "VARCHAR(12)", "may_lose"],
    ["DOUBLE", "VARCHAR(23)", "both"],
    ["DOUBLE", "TEXT", "may_lose"],
    // Refused: no predicates, or a conversion that reads the session.
    ["INT", "VARBINARY(20)", undefined],
    ["TIME", "TIMESTAMP", undefined],
    ["DATE", "INT", undefined],
    ["TIMESTAMP", "DATETIME", undefined],
    ["DATETIME", "TIMESTAMP", undefined],
    ["TIME", "DATETIME", undefined],
    ["INT", "INT", undefined],
    ["INT", "BIGINT GENERATED ALWAYS AS (1) STORED", undefined],
  ] as const) {
    assert.equal(classify(from, to), expected, `${from} → ${to}`);
  }
});

test("mysql: every ordered pair of types is lossless, classified or refused with a reason", () => {
  assert.deepEqual(Object.keys(modelledTypes).toSorted(), [...typeNames].toSorted());
  const types = Object.values(modelledTypes).flat();
  const columns = new Map(
    types.map((type) => [
      type,
      changeOf(modelOf(`CREATE TABLE t (c ${type})`), modelOf(`CREATE TABLE t (c ${type})`)).after,
    ]),
  );
  for (const from of types) {
    for (const to of types) {
      const change: TypeChange = { after: columns.get(to)!, before: columns.get(from)! };
      const label = `${from} → ${to}`;
      const conversion = typeConversion(change);
      const refusal = typeChangeRefusal(change);
      const classification = typeChange.classify(change);
      // Only equal types convert nothing: BOOLEAN is TINYINT.
      if (conversion === undefined) {
        assert.equal(from, to, label);
        assert.equal(refusal ?? classification, undefined, label);
        continue;
      }
      assert.equal((refusal === undefined) !== (classification === undefined), true, label);
      if (refusal !== undefined) {
        assert.match(refusal, /is not supported, because (?!undefined)\S.*; add a column/, label);
      } else {
        assert.ok(typeof conversion === "object", label);
        const predicates = [conversion.convertible, conversion.kept].filter(Boolean).length;
        assert.equal(predicates === 0, classification === "lossless", label);
      }
    }
  }
});

test("mysql: no type change lowers without an answer unless it is lossless", () => {
  const types = Object.values(modelledTypes).flat();
  const models = new Map(types.map((type) => [type, modelOf(`CREATE TABLE t (c ${type})`)]));
  const textual = /^(CHAR|VARCHAR|\w*TEXT|ENUM|SET)\b/;
  for (const from of types) {
    for (const to of types) {
      if (from === to) {
        continue;
      }
      const label = `${from} → ${to}`;
      const before = models.get(from)!;
      const after = models.get(to)!;
      const result = Effect.runSync(
        Effect.result(lowerMigration(upMigration(before, after), before, after)),
      );
      const change = changeOf(before, after);
      const classification = typeChange.classify(change);
      if (Result.isSuccess(result)) {
        // Equal types, as BOOLEAN and TINYINT, convert no value.
        assert.ok(classification === "lossless" || typeConversion(change) === undefined, label);
        continue;
      }
      assert.ok(result.failure instanceof MigrationPlanError, label);
      const codes = result.failure.diagnostics.map(({ code }) => code);
      // A column that loses its declared charset has no known one.
      if (from.includes("CHARACTER SET") && textual.test(to) && !to.includes("CHARACTER SET")) {
        assert.deepEqual(codes, ["UnresolvedCharset"], label);
        continue;
      }
      assert.notEqual(classification, "lossless", label);
      assert.deepEqual(
        codes,
        [classification === undefined ? "UnsupportedTypeChange" : "UnresolvedTypeChange"],
        label,
      );
    }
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

test("mysql: text changes ask the failure and loss questions of their guards", () => {
  const guardsOf = (from: string, to: string, resolutions: Resolutions) =>
    scriptStatements(
      migrationScript(
        modelOf(`CREATE TABLE t (c ${from})`),
        modelOf(`CREATE TABLE t (c ${to})`),
        resolutions,
      ),
    ).slice(0, -1);
  const guard = (number: number, predicate: string) =>
    `ALTER TABLE t ADD CONSTRAINT __uncutsql_guard_${number} CHECK (${predicate})`;
  assert.deepEqual(
    guardsOf("VARCHAR(9)", "VARCHAR(5)", { "t.c:failure": { action: "accept_failure" } }),
    [guard(1, "CHAR_LENGTH(c) <= 5")],
  );
  assert.deepEqual(
    guardsOf("VARCHAR(9)", "VARCHAR(5)", { "t.c:failure": { fallback: { literal: "it's" } } }),
    ["UPDATE t SET c = 'it''s' WHERE NOT CHAR_LENGTH(c) <= 5", guard(1, "CHAR_LENGTH(c) <= 5")],
  );
  assert.deepEqual(guardsOf("VARCHAR(9)", "CHAR(9)", { "t.c:loss": { action: "guard" } }), [
    guard(1, "CHAR_LENGTH(c) = CHAR_LENGTH(RTRIM(c))"),
  ]);
  assert.deepEqual(
    guardsOf("VARCHAR(9)", "CHAR(9)", { "t.c:loss": { action: "accept_loss" } }),
    [],
  );
});

test("mysql: VARCHAR to INT asks the failure and loss questions and guards the spelling", () => {
  const before = "CREATE TABLE t (c VARCHAR(20))";
  const after = "CREATE TABLE t (c INT)";
  const spelled = (resolutions: Resolutions) =>
    scriptStatements(migrationScript(modelOf(before), modelOf(after), resolutions));
  const guarded = spelled({
    "t.c:failure": { action: "accept_failure" },
    "t.c:loss": { action: "guard" },
  });
  assert.equal(guarded.length, 3);
  const [failure, loss] = guarded;
  assert.match(
    failure!,
    /CHECK \(\(CASE WHEN NOT REGEXP_LIKE\(c, '.*', 'c'\) THEN FALSE .*\) IS NOT FALSE\)$/,
  );
  assert.match(loss!, /THEN CAST\(CAST\(CAST\(CAST\(c AS DECIMAL\(65, 30\)\) AS DECIMAL\(65/);
  assert.equal(
    spelled({ "t.c:failure": { action: "accept_failure" }, "t.c:loss": { action: "accept_loss" } })
      .length,
    2,
  );
  const [update, constraint] = spelled({
    "t.c:failure": { fallback: { literal: -7 } },
    "t.c:loss": { action: "accept_loss" },
  });
  assert.match(update!, /^UPDATE t SET c = '-7' WHERE NOT \(CASE /);
  assert.match(constraint!, /^ALTER TABLE t ADD CONSTRAINT __uncutsql_guard_1 CHECK/);
  for (const resolutions of [
    { "t.c:failure": { action: "accept_failure" }, "t.c:loss": { action: "guard" } },
    { "t.c:failure": { fallback: { literal: -7 } }, "t.c:loss": { action: "accept_loss" } },
  ] as const) {
    const script = migrationScript(modelOf(before), modelOf(after), resolutions);
    for (const line of scriptStatements(script)) {
      const parsed = Effect.runSync(document(schema, trivia).decode(`${line};`));
      assert.equal(Effect.runSync(grammar.statement.encode(parsed[0]!)), line);
    }
    assert.deepEqual(
      reviewed(before, after, resolutions, script),
      { authored: 0, refusals: [] },
      JSON.stringify(resolutions),
    );
  }
  // The canonical text of a DECIMAL has the scale's digits.
  const decimal = "CREATE TABLE t (c DECIMAL(5, 2))";
  const resolutions: Resolutions = {
    "t.c:failure": { fallback: { literal: 1.5 } },
    "t.c:loss": { action: "accept_loss" },
  };
  const script = migrationScript(modelOf(before), modelOf(decimal), resolutions);
  assert.match(script, /UPDATE t SET c = '1\.50' /);
  assert.deepEqual(reviewed(before, decimal, resolutions, script), { authored: 0, refusals: [] });
});

test("mysql: INT to text asks only when the longest number does not fit", () => {
  const before = modelOf("CREATE TABLE t (c INT)");
  assert.deepEqual(
    scriptStatements(migrationScript(before, modelOf("CREATE TABLE t (c VARCHAR(11))"))),
    ["ALTER TABLE t MODIFY COLUMN c VARCHAR(11)"],
  );
  assert.deepEqual(
    scriptStatements(
      migrationScript(before, modelOf("CREATE TABLE t (c VARCHAR(5))"), {
        "t.c:failure": { action: "accept_failure" },
      }),
    )[0],
    "ALTER TABLE t ADD CONSTRAINT __uncutsql_guard_1 CHECK (CHAR_LENGTH(CAST(c AS CHAR)) <= 5)",
  );
});

test("mysql: the guard of each text change is plumbing", () => {
  // A failure guard, and a loss guard where trailing spaces can be cut.
  for (const [from, to, count] of [
    ["TEXT", "VARCHAR(9) CHARACTER SET ascii", 2],
    ["TEXT", "VARCHAR(9) CHARACTER SET latin1", 2],
    ["TEXT", "TINYTEXT CHARACTER SET utf8mb3", 1],
  ] as const) {
    const before = `CREATE TABLE t (c ${from})`;
    const script = migrationScript(modelOf(before), modelOf(`CREATE TABLE t (c ${to})`), {
      "t.c:failure": { action: "accept_failure" },
      "t.c:loss": { action: "guard" },
    });
    const guards = flowsOf(`${before};\n${script}`).flatMap((flow) =>
      flow._tag === "DataFlow" ? [flow.guard?.kind] : [],
    );
    assert.deepEqual(guards.filter(Boolean), Array(count).fill("type_change"), script);
  }
});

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
  for (const [from, to, because, converting] of [
    [
      "TIMESTAMP NULL",
      "DATETIME",
      "the result reads the session time_zone",
      ", converting with CONVERT_TZ",
    ],
    ["TIME", "DATE", "the result reads the current date", ""],
    ["INT", "VARBINARY(20)", "only a text or a binary type converts to and from a binary type", ""],
  ] as const) {
    assert.deepEqual(refusalsOf(`CREATE TABLE t (a ${from})`, `CREATE TABLE t (a ${to})`), [
      `UnsupportedTypeChange: Column a of t: changing ${from.replace(" NULL", "")} to ${to} is not supported, because ${because}; ${remedy}${converting}`,
    ]);
  }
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
});

const reasonOf = (from: string, to: string, value: number | boolean | string | null) =>
  typeChange.validateFallback(
    changeOf(modelOf(`CREATE TABLE t (c ${from})`), modelOf(`CREATE TABLE t (c ${to})`)),
    value,
  );

test("mysql: a fallback fits when the source can hold it and converts to it exactly", () => {
  for (const [from, to, value] of [
    ["BIGINT", "INT", 0],
    ["BIGINT", "INT", -2147483648],
    ["INT", "INT UNSIGNED", 7],
    ["INT", "BOOLEAN", true],
    ["DECIMAL(20, 2)", "INT", 5],
    ["DOUBLE", "FLOAT", 0.5],
    ["DOUBLE", "DECIMAL(5, 2)", 0.1],
    ["BIGINT", "INT NOT NULL", 1],
    ["BIGINT", "INT", null],
    ["BIGINT", "INT, CHECK (c IN (0, 1))", 1],
    ["BIGINT", "INT, CHECK (c BETWEEN 0 AND 9)", 9],
    ["BIGINT", "INT, CHECK (c > 0)", null],
    // A literal that satisfies the CHECK of the table before the change.
    ["BIGINT, CHECK (c > 0)", "INT", 1],
    ["BIGINT, CHECK (c > 0)", "INT", null],
    // A CHECK core cannot evaluate is left to the server.
    ["BIGINT", "INT, CHECK (ABS(c) > 5)", 1],
    ["BIGINT, CHECK (ABS(c) > 5)", "INT", 1],
    ["VARCHAR(9), CHECK (c <> '0')", "INT", 0],
    ["VARCHAR(9)", "VARCHAR(3)", "abc"],
    ["TEXT", "TINYTEXT", ""],
    ["VARCHAR(9)", "CHAR(3)", "ab"],
    ["VARCHAR(9)", "VARCHAR(3), CHECK (c <> 'x')", "y"],
    ["VARCHAR(9)", "INT", 7],
    ["TEXT", "DECIMAL(5, 2)", 1.5],
    ["VARCHAR(9)", "BOOLEAN", true],
    ["CHAR(9)", "DOUBLE", 0.5],
    ["INT", "VARCHAR(5)", "-7"],
    ["DECIMAL(5, 2)", "VARCHAR(9)", "-1.50"],
    ["DECIMAL(3, 3)", "CHAR(9)", "0.500"],
    ["FLOAT", "VARCHAR(12)", "-1.5e20"],
    ["DOUBLE", "VARCHAR(30)", "-0.000012345"],
  ] as const) {
    assert.equal(reasonOf(from, to, value), undefined, `${from} → ${to}: ${value}`);
  }
});

test("mysql: fallbacks of dates, times, years, binary types and JSON", () => {
  for (const [from, to, value] of [
    ["DATETIME(6)", "DATE", "2020-01-02"],
    ["DATETIME(6)", "DATETIME(1)", "2020-01-02 00:00:00.5"],
    ["VARCHAR(40)", "DATE", "2020-01-02"],
    ["VARCHAR(40)", "TIME(3)", "-100:00:00.500"],
    ["VARCHAR(40)", "YEAR", 0],
    ["INT", "YEAR", 1999],
    ["DATE", "VARCHAR(10) CHARACTER SET latin1", "2020-01-02"],
    ["YEAR", "TINYINT", 0],
    ["VARBINARY(9)", "VARBINARY(2)", "ab"],
    ["BLOB", "BINARY(2)", "ab"],
    ["VARCHAR(9)", "VARBINARY(2)", "ab"],
    ["VARBINARY(9)", "VARCHAR(2) CHARACTER SET latin1", "ab"],
    ["VARCHAR(40)", "JSON", '{"b": 1, "aa": [1.5, "é", null]}'],
    ["JSON", "VARCHAR(5)", '"ab"'],
  ] as const) {
    assert.equal(reasonOf(from, to, value), undefined, `${from} → ${to}: ${value}`);
  }
  const target = /does not fit the target type/;
  const source = /not a value of the source type .*accept_failure/;
  // Literals the source cannot hold, which the fill of the layout writes.
  for (const [from, to, value] of [
    ["TINYINT", "YEAR", 1999],
    ["BINARY(9)", "BINARY(2)", "ab"],
    ["JSON", "VARCHAR(5)", "a"],
    ["ENUM(\u0027a\u0027, \u0027b\u0027)", "ENUM(\u0027a\u0027, \u0027c\u0027)", "c"],
    ["VARCHAR(3)", "INT", 99999],
    ["INT", "DECIMAL(20, 0)", 3000000000],
    ["VARCHAR(20)", "FLOAT", 16777216],
    ["CHAR(9)", "VARCHAR(3)", "a "],
    // The CHECK of the table before the change does not constrain the fill.
    ["INT, CHECK (c > 0)", "BIGINT UNSIGNED", 3000000000],
  ] as const) {
    assert.equal(reasonOf(from, to, value), undefined, `${from} → ${to}: ${value}`);
  }
  for (const [from, to, value, reason] of [
    // The fill would not store what the MODIFY stores.
    ["DECIMAL(5, 2)", "INT UNSIGNED", 3000000000, source],
    ["DECIMAL(5, 2)", "YEAR", 1999, source],
    ["VARCHAR(40)", "DATE", "2020-1-2", target],
    ["VARCHAR(40)", "DATE", "2019-02-29", target],
    ["VARCHAR(40)", "DATETIME", "2020-01-02", target],
    ["VARCHAR(40)", "TIME", "-00:00:00", target],
    ["VARCHAR(40)", "YEAR", "2020", target],
    ["INT", "YEAR", 5, target],
    ["VARBINARY(9)", "BINARY(2)", "a", target],
    ["VARCHAR(9)", "VARBINARY(2)", "é", source],
    ["VARCHAR(40)", "JSON", '{"aa":2}', target],
    ["VARCHAR(40)", "JSON", '{"aa": 2, "b": 1}', target],
    ["VARCHAR(40)", "JSON", "1.0", target],
    ["VARCHAR(40)", "JSON", "{", target],
  ] as const) {
    assert.match(reasonOf(from, to, value) ?? "", reason, `${from} → ${to}: ${value}`);
  }
});

test("mysql: a refused fallback says why", () => {
  const target = /does not fit the target type/;
  const nullable = /requires a nullable column/;
  const check = /violates a CHECK constraint/;
  const sourceCheck = /CHECK constraint of the table before the change/;
  for (const [from, to, value, reason] of [
    ["BIGINT", "INT", 2147483648, target],
    ["BIGINT", "INT", 1.5, target],
    ["BIGINT", "INT", "1", target],
    ["BIGINT", "INT", true, target],
    ["INT", "BOOLEAN", 1, target],
    ["INT", "INT UNSIGNED", -1, target],
    ["DECIMAL(5, 2)", "DECIMAL(5, 3)", 100, target],
    ["BIGINT", "FLOAT", 16777217, target],
    ["BIGINT NOT NULL", "INT", null, nullable],
    ["BIGINT", "INT NOT NULL", null, nullable],
    ["BIGINT", "INT, CHECK (c > 0)", 0, check],
    ["BIGINT", "INT, CHECK (c NOT IN (0, 1))", 1, check],
    ["BIGINT", "INT, CHECK (c NOT BETWEEN 0 AND 9)", 9, check],
    ["BIGINT", "INT, CHECK (c IS NOT NULL)", null, check],
    ["BIGINT", "INT GENERATED ALWAYS AS (1) STORED", 1, /generated column/],
    ["VARCHAR(9)", "VARCHAR(3)", "abcd", target],
    ["VARCHAR(9)", "VARCHAR(3)", "abc ", target],
    ["VARCHAR(9)", "CHAR(3)", "a ", target],
    ["VARCHAR(9)", "VARCHAR(3)", 1, target],
    ["VARCHAR(9)", "VARCHAR(3) CHARACTER SET latin1", "é", target],
    ["VARCHAR(9)", "INT", "7", target],
    ["VARCHAR(9)", "DECIMAL(5, 2)", 1000, target],
    ["VARCHAR(90)", "DOUBLE", 1e300, target],
    ["VARCHAR(9)", "VARCHAR(3) COLLATE utf8mb4_0900_bin, CHECK (c <> 'x')", "x", check],
    // The CHECK of the table before the change still holds when the UPDATE writes the literal.
    ["BIGINT, CHECK (c > 0)", "INT", 0, sourceCheck],
    ["BIGINT, CHECK (c > 0)", "INT, CHECK (c >= 0)", 0, sourceCheck],
    ["VARCHAR(9) COLLATE utf8mb4_0900_bin, CHECK (c <> '0')", "INT", 0, sourceCheck],
    ["INT, CHECK (c > 0)", "VARCHAR(5)", "-7", sourceCheck],
    ["BIGINT, CHECK (c IS NOT NULL)", "INT", null, sourceCheck],
  ] as const) {
    assert.match(reasonOf(from, to, value) ?? "", reason, `${from} → ${to}: ${value}`);
  }
});

const fallbackBefore = `CREATE TABLE p (id BIGINT PRIMARY KEY);
CREATE TABLE a (n BIGINT, d DOUBLE, at TIMESTAMP NULL ON UPDATE CURRENT_TIMESTAMP, FOREIGN KEY (n) REFERENCES p (id))`;
const fallbackAfter = `CREATE TABLE p (id INT PRIMARY KEY);
CREATE TABLE b (m INT, d FLOAT, at TIMESTAMP NULL ON UPDATE CURRENT_TIMESTAMP, FOREIGN KEY (m) REFERENCES p (id))`;
const fallbackResolutions: Resolutions = {
  a: { action: "rename", target: "b" },
  "a.d:failure": { fallback: { literal: 0.5 } },
  "a.d:loss": { action: "guard" },
  "a.n": { action: "rename", target: "m" },
  "a.n:failure": { fallback: { literal: -7 } },
  "p.id:failure": { action: "accept_failure" },
};
const inRange = "d >= -3.4028234663852886e38 AND d <= 3.4028234663852886e38";

test("mysql: each fallback is an UPDATE and its guard after the foreign keys are dropped", () => {
  const script = migrationScript(
    modelOf(fallbackBefore),
    modelOf(fallbackAfter),
    fallbackResolutions,
  );
  const statements = scriptStatements(script);
  assert.deepEqual(statements.slice(0, 7), [
    "ALTER TABLE p ADD CONSTRAINT __uncutsql_guard_1 CHECK (id >= -2147483648 AND id <= 2147483647)",
    `ALTER TABLE a ADD CONSTRAINT __uncutsql_guard_2 CHECK ((CASE WHEN ${inRange} THEN CAST(CAST(d AS FLOAT) AS DOUBLE) = d ELSE TRUE END) IS NOT FALSE)`,
    "ALTER TABLE a DROP FOREIGN KEY a_ibfk_1",
    "UPDATE a SET n = -7, `at` = `at` WHERE NOT (n >= -2147483648 AND n <= 2147483647)",
    "ALTER TABLE a ADD CONSTRAINT __uncutsql_guard_3 CHECK (n >= -2147483648 AND n <= 2147483647)",
    `UPDATE a SET d = 0.5, \`at\` = \`at\` WHERE NOT (${inRange})`,
    `ALTER TABLE a ADD CONSTRAINT __uncutsql_guard_4 CHECK (${inRange})`,
  ]);
  assert.match(
    statements.join("\n"),
    /ALTER TABLE b DROP CHECK __uncutsql_guard_2, DROP CHECK __uncutsql_guard_3, DROP CHECK __uncutsql_guard_4, /,
  );
  for (const line of statements) {
    const parsed = Effect.runSync(document(schema, trivia).decode(`${line};`));
    assert.equal(Effect.runSync(grammar.statement.encode(parsed[0]!)), line);
  }
});

const before1 = "CREATE TABLE t (a BIGINT, u INT)";
const after1 = "CREATE TABLE t (a INT, u INT)";

/** The classes of the data flows of `script` after the `before` schema, and core's refusals. */
const reviewed = (
  beforeSql: string,
  afterSql: string,
  resolutions: Resolutions,
  script: string,
) => {
  const before = modelOf(beforeSql);
  const after = modelOf(afterSql);
  // A retype asks no question of another subject.
  const decisions = Effect.runSync(answeredDecisions(before, after, resolutions))
    .decisions as readonly MigrationDecision[];
  const flows = flowsOf(`${beforeSql};\n${script}`).slice(beforeSql.split(";").length);
  const input = { flows, typeChange: dialect.typeChange };
  return {
    authored: classifyFlows({ ...input, after, before, decisions }).filter(
      (item) => item.class === "authored",
    ).length,
    refusals: checkDataFlows({
      ...input,
      after,
      answers: decisions,
      fitGuard: dialect.fitGuard,
      schema: before,
    }).refusals,
  };
};

test("mysql: the generated fallback script holds nothing authored", () => {
  for (const [beforeSql, afterSql, resolutions] of [
    [before1, after1, { "t.a:failure": { fallback: { literal: 0 } } }],
    [before1, after1, { "t.a:failure": { fallback: { literal: null } } }],
    [fallbackBefore, fallbackAfter, fallbackResolutions],
    // A change of charset alone, and one to CHAR, are conversions the answers explain.
    [
      "CREATE TABLE t (a TEXT)",
      "CREATE TABLE t (a TEXT CHARACTER SET utf8mb4)",
      { "t.a:failure": { action: "accept_failure" } },
    ],
    [
      "CREATE TABLE t (a TEXT)",
      "CREATE TABLE t (a TEXT CHARACTER SET utf8mb4)",
      { "t.a:failure": { fallback: { literal: "x" } } },
    ],
    [
      "CREATE TABLE t (a VARCHAR(9))",
      "CREATE TABLE t (a CHAR(9))",
      { "t.a:loss": { action: "accept_loss" } },
    ],
  ] as const) {
    const script = migrationScript(modelOf(beforeSql), modelOf(afterSql), resolutions);
    assert.deepEqual(reviewed(beforeSql, afterSql, resolutions, script), {
      authored: 0,
      refusals: [],
    });
  }
});

test("mysql: an edited fallback UPDATE is authored", () => {
  const resolutions: Resolutions = { "t.a:failure": { fallback: { literal: 0 } } };
  const script = migrationScript(modelOf(before1), modelOf(after1), resolutions);
  const [update, guard] = scriptStatements(script);
  for (const [from, to] of [
    ["SET a = 0", "SET a = 1"],
    ["SET a = 0", "SET a = 0, u = 1"],
    [" WHERE NOT (a >= -2147483648 AND a <= 2147483647)", ""],
    ["WHERE NOT (a >= -2147483648 AND a <= 2147483647)", "WHERE u = 1"],
    // The guard no longer follows the UPDATE.
    [`${update};\n${guard};`, `${guard};\n${update};`],
  ] as const) {
    const edited = script.replace(from, to);
    assert.notEqual(edited, script, from);
    assert.equal(reviewed(before1, after1, resolutions, edited).authored, 1, `${from} → ${to}`);
  }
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

test("mysql: ENUM and SET changes guard the exact text, and their guards are plumbing", () => {
  const exact = "CAST(CAST(c AS CHAR) AS BINARY)";
  for (const [from, to, first] of [
    ["ENUM('a','b')", "ENUM('a','x')", `${exact} IN ('a', 'x')`],
    ["ENUM('a','b')", "VARCHAR(0)", `${exact} NOT IN ('a', 'b')`],
    ["SET('a','b')", "SET('a')", undefined],
    ["VARCHAR(9)", "SET('a','')", undefined],
    ["SET('a','b')", "VARCHAR(2)", "CHAR_LENGTH(c) <= 2"],
  ] as const) {
    const before = `CREATE TABLE t (c ${from})`;
    for (const failure of [
      { action: "accept_failure" },
      { fallback: { literal: to === "VARCHAR(0)" ? null : "a" } },
    ] as const) {
      if (to === "VARCHAR(0)" && "fallback" in failure) {
        continue;
      }
      const resolutions: Resolutions = {
        "t.c:failure": failure,
        ...(classify(from, to) === "both" ? { "t.c:loss": { action: "guard" } } : {}),
      };
      const script = migrationScript(
        modelOf(before),
        modelOf(`CREATE TABLE t (c ${to})`),
        resolutions,
      );
      if (first !== undefined && "action" in failure) {
        assert.equal(
          scriptStatements(script)[0],
          `ALTER TABLE t ADD CONSTRAINT __uncutsql_guard_1 CHECK (${first})`,
        );
      }
      for (const line of scriptStatements(script)) {
        const parsed = Effect.runSync(document(schema, trivia).decode(`${line};`));
        assert.equal(Effect.runSync(grammar.statement.encode(parsed[0]!)), line);
      }
      const flows = flowsOf(`${before};\n${script}`);
      assert.ok(
        flows.some((flow) => flow._tag === "DataFlow" && flow.guard?.kind === "type_change"),
        script,
      );
      assert.deepEqual(
        reviewed(before, `CREATE TABLE t (c ${to})`, resolutions, script),
        { authored: 0, refusals: [] },
        script,
      );
    }
  }
});

test("mysql: appended and reordered labels ask nothing", () => {
  for (const type of ["ENUM", "SET"]) {
    assert.deepEqual(
      scriptStatements(
        migrationScript(
          modelOf(`CREATE TABLE t (c ${type}('a','b'))`),
          modelOf(`CREATE TABLE t (c ${type}('b','a','c'))`),
        ),
      ),
      [`ALTER TABLE t MODIFY COLUMN c ${type}('b', 'a', 'c')`],
    );
  }
});

test("mysql: a fallback of an ENUM or SET change is a label of both types", () => {
  for (const [from, to, value] of [
    ["ENUM('a','b')", "ENUM('a')", "a"],
    ["SET('a','x','b')", "SET('a','b')", "a,b"],
    ["SET('a','x')", "SET('a')", ""],
    ["VARCHAR(9)", "ENUM('a')", "a"],
    ["ENUM('a','bcd')", "VARCHAR(2)", "a"],
    ["ENUM('b')", "ENUM('a')", "a"],
  ] as const) {
    assert.equal(reasonOf(from, to, value), undefined, `${from} → ${to}: ${value}`);
  }
  const target = /does not fit the target type/;
  for (const [from, to, value, reason] of [
    ["ENUM('a','b')", "ENUM('a')", "b", /violates a CHECK|does not fit/],
    ["ENUM('a','b')", "ENUM('a')", "A", target],
    ["ENUM('a','b')", "ENUM('a')", "a ", target],
    ["ENUM('a','b')", "ENUM('a')", "1", target],
    ["SET('a','b','x')", "SET('a','b')", "b,a", target],
    ["SET('a','x')", "SET('a')", "x", target],
    ["ENUM('a','b')", "ENUM('a')", 1, target],
  ] as const) {
    assert.match(reasonOf(from, to, value) ?? "", reason, `${from} → ${to}: ${value}`);
  }
});

test("mysql: a number is not converted to or from an ENUM or SET", () => {
  for (const [from, to, through] of [
    ["INT", "ENUM('a')", "index of an ENUM"],
    ["SET('a')", "INT", "bitmask of a SET"],
  ] as const) {
    assert.match(
      refusalsOf(`CREATE TABLE t (c ${from})`, `CREATE TABLE t (c ${to})`)[0]!,
      new RegExp(`MySQL converts through the ${through} label, not its text`),
    );
  }
});

const inInt = (column: string) =>
  `CAST(CAST(${column} AS CHAR) AS BINARY) IN (\u0027a\u0027, \u0027c\u0027)`;
const fill = (column: string, convertible: string, literal: string) =>
  `CASE WHEN ${column} IS NULL THEN NULL WHEN ${convertible} THEN ${column} ELSE ${literal} END`;

const labelled = (labels: string, extra = "") =>
  `CREATE TABLE t (i INT PRIMARY KEY, c ENUM(${labels})${extra})`;
const filled: Resolutions = { "t.c:failure": { fallback: { literal: "c" } } };
const fillBefore = labelled("\u0027a\u0027, \u0027b\u0027");
const fillAfter = labelled("\u0027a\u0027, \u0027c\u0027");

test("mysql: a literal the source type cannot hold is written by a fill in the layout", () => {
  const script = migrationScript(modelOf(fillBefore), modelOf(fillAfter), filled);
  assert.doesNotMatch(script, /-- Fill/);
  assert.match(script, /^-- Expand$/m);
  assert.deepEqual(scriptStatements(script), [
    "ALTER TABLE t RENAME COLUMN c TO __uncutsql_old_c",
    "ALTER TABLE t ADD COLUMN c ENUM(\u0027a\u0027, \u0027c\u0027) AFTER i",
    `UPDATE t SET c = ${fill("__uncutsql_old_c", inInt("__uncutsql_old_c"), "\u0027c\u0027")}`,
    "ALTER TABLE t DROP COLUMN __uncutsql_old_c",
  ]);
  assert.ok(script.indexOf("UPDATE t") < script.indexOf("-- Contract"));
});

const losing = (type: string) =>
  `CREATE TABLE t (i INT PRIMARY KEY, d ${type}, at DATETIME NULL ON UPDATE CURRENT_TIMESTAMP)`;
const losingAnswers: Resolutions = {
  "t.d:failure": { fallback: { literal: 999999 } },
  "t.d:loss": { action: "guard" },
};

test("mysql: the loss guard of a filled column precedes the fill on the temporary name", () => {
  const statements = scriptStatements(
    migrationScript(modelOf(losing("VARCHAR(5)")), modelOf(losing("INT")), losingAnswers),
  );
  assert.equal(statements.length, 5);
  assert.match(
    statements[2]!,
    /^ALTER TABLE t ADD CONSTRAINT __uncutsql_guard_1 CHECK \(\(CASE WHEN .*__uncutsql_old_d/,
  );
  assert.match(
    statements[3]!,
    /^UPDATE t SET d = CASE WHEN __uncutsql_old_d IS NULL THEN NULL .* ELSE \u0027999999\u0027 END, `at` = `at`$/,
  );
  assert.equal(statements[4], "ALTER TABLE t DROP COLUMN __uncutsql_old_d");
});

const besideBefore = "CREATE TABLE t (i INT PRIMARY KEY, n VARCHAR(3), o INT)";
const besideAfter = "CREATE TABLE t (i INT PRIMARY KEY, m INT, p INT)";
const besideAnswers: Resolutions = {
  "t.n": { action: "rename", target: "m" },
  "t.n:failure": { fallback: { literal: 99999 } },
  "t.n:loss": { action: "accept_loss" },
  "t.o": { action: "migrate" },
};

test("mysql: the fill of a renamed column precedes the fill comment of a migrated one", () => {
  const script = migrationScript(modelOf(besideBefore), modelOf(besideAfter), besideAnswers);
  const statements = scriptStatements(script);
  assert.equal(statements[0], "ALTER TABLE t ADD COLUMN m INT AFTER i, ADD COLUMN p INT AFTER m");
  assert.match(
    statements[1]!,
    /^UPDATE t SET m = CASE WHEN n IS NULL .* ELSE \u002799999\u0027 END$/,
  );
  assert.ok(script.indexOf("UPDATE t") < script.indexOf("-- Fill: "));
  assert.match(script, /^-- t\.o still holds the old values\.$/m);
  assert.doesNotMatch(script, /-- t\.n/);
  assert.equal(statements[2], "ALTER TABLE t DROP COLUMN n, DROP COLUMN o");
});

test("mysql: a generated fill and its loss guard are plumbing, an edited fill is authored", () => {
  const bool = (type: string) => `CREATE TABLE t (c ${type})`;
  for (const [beforeSql, afterSql, resolutions] of [
    [fillBefore, fillAfter, filled],
    [losing("VARCHAR(5)"), losing("INT"), losingAnswers],
    // A boolean and a year are written as texts in a text column.
    [
      bool("VARCHAR(3)"),
      bool("BOOLEAN, d INT"),
      { "t.c:failure": { fallback: { literal: true } }, "t.c:loss": { action: "accept_loss" } },
    ],
    [
      bool("TINYINT"),
      bool("YEAR"),
      { "t.c:failure": { fallback: { literal: 1999 } }, "t.c:loss": { action: "accept_loss" } },
    ],
  ] as const) {
    const answers = resolutions as Resolutions;
    const script = migrationScript(modelOf(beforeSql), modelOf(afterSql), answers);
    assert.deepEqual(
      reviewed(beforeSql, afterSql, answers, script),
      { authored: 0, refusals: [] },
      script,
    );
  }
  const script = migrationScript(modelOf(fillBefore), modelOf(fillAfter), filled);
  for (const [from, to] of [
    ["ELSE \u0027c\u0027 END", "ELSE \u0027a\u0027 END"],
    ["WHEN __uncutsql_old_c IS NULL THEN NULL ", ""],
    [" ELSE \u0027c\u0027 END", " ELSE \u0027c\u0027 END WHERE i = 1"],
    ["ELSE \u0027c\u0027 END", "ELSE \u0027c\u0027 END, i = i + 1"],
  ] as const) {
    const edited = script.replace(from, to);
    assert.notEqual(edited, script, from);
    assert.equal(reviewed(fillBefore, fillAfter, filled, edited).authored, 1, `${from} → ${to}`);
  }
});
