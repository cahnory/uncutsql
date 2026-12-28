// `restoreDefinitions` puts catalog texts of checks, generated columns and column defaults back
// into a model: exact identity, whole-table refusal and untouched inputs.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";

import { restoreDefinitions } from "../src/extract.ts";
import type { ExtractDefinitions } from "../src/extract.ts";
import {
  canonicalDatabaseSchema,
  expression,
  fromDatabaseSchema,
  schema,
  toDatabaseSchema,
  trivia,
} from "../src/index.ts";
import { schemaParts } from "../src/schema-parts.ts";

const schemaDocument = document(schema, trivia);
const expressionDocument = document(expression, trivia);

const defaults = {
  connection: { charset: "utf8mb4", collation: "utf8mb4_0900_ai_ci" },
  server: { charset: "utf8mb4", collation: "utf8mb4_0900_ai_ci" },
};

const modelOf = (sql: string): DatabaseSchema =>
  Effect.runSync(Effect.flatMap(schemaDocument.decode(sql), (items) => toDatabaseSchema(items)));

const canonicalOf = (model: DatabaseSchema): DatabaseSchema =>
  Effect.runSync(canonicalDatabaseSchema(model, defaults));

const reducedOf = (sql: string): DatabaseSchema => canonicalOf(modelOf(sql));

const restore = (model: DatabaseSchema, definitions: ExtractDefinitions) =>
  Effect.runSync(restoreDefinitions(model, definitions));

const sqlOf = (model: DatabaseSchema): string =>
  Effect.runSync(schemaDocument.encode(Effect.runSync(fromDatabaseSchema(model))));

const astOf = (text: string) => Effect.runSync(expressionDocument.decode(text));

const summary = (result: ReturnType<typeof restore>) =>
  result.refusals.map((item) => [item.kind, item.name, item.detail, item.unit]);

const t = { name: "t" };

test("checks, generated columns and defaults are restored and read back", () => {
  const reduced = reducedOf(`
    CREATE TABLE t (
      a INT DEFAULT (1 + 1),
      b INT AS (a * 2) VIRTUAL,
      c INT AS (a + 1) STORED,
      d TIMESTAMP DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      e INT CHECK (e > 0),
      s VARCHAR(4) DEFAULT ('NULL'),
      CONSTRAINT a_small CHECK (a < 10)
    )`);
  const definitions: ExtractDefinitions = {
    checks: [
      { name: "t_chk_1", table: t, text: "e > 0" },
      { name: "a_small", table: t, text: "a < 10" },
    ],
    columns: [
      { column: "a", table: t, text: "1 + 1" },
      { column: "b", table: t, text: "a * 2" },
      { column: "c", table: t, text: "a + 1" },
      { column: "d", table: t, text: "current_timestamp(3)" },
      { column: "s", table: t, text: "'NULL'" },
    ],
  };
  const snapshot = JSON.stringify([reduced, definitions]);
  const restored = restore(reduced, definitions);
  assert.deepEqual(restored.refusals, []);
  const [a, b, c, d, , s] = restored.model.tables[0]!.columns;
  assert.deepEqual(a!.constraints, [
    { kind: "Default", properties: { expression: astOf("1 + 1") } },
  ]);
  assert.deepEqual(b!.constraints, [
    { kind: "Generated", properties: { expression: astOf("a * 2"), storage: "VIRTUAL" } },
  ]);
  assert.deepEqual(c!.constraints, [
    { kind: "Generated", properties: { expression: astOf("a + 1"), storage: "STORED" } },
  ]);
  assert.deepEqual(d!.constraints, [
    { kind: "Default", properties: { now: 3 } },
    { kind: "OnUpdate", properties: { now: 3 } },
  ]);
  assert.deepEqual(s!.constraints, [
    { kind: "Default", properties: { expression: astOf("'NULL'") } },
  ]);
  const sql = sqlOf(restored.model);
  assert.ok(sql.includes("CONSTRAINT a_small CHECK (a < 10)"), sql);
  assert.ok(sql.includes("DEFAULT (1 + 1)"), sql);
  assert.deepEqual(reducedOf(sql), reduced);
  assert.deepEqual(restore(restored.model, definitions), restored);
  assert.equal(JSON.stringify([reduced, definitions]), snapshot);
});

test("restored qualified and unqualified tables are written as schema parts", () => {
  for (const [sql, table, path] of [
    ["CREATE TABLE t (a INT DEFAULT (1 + 1))", t, ["2-tables", "conn", "t"]],
    [
      "CREATE DATABASE app; CREATE TABLE app.t (a INT DEFAULT (1 + 1))",
      { name: "t", schema: "app" },
      ["2-tables", "app", "t"],
    ],
  ] as const) {
    const reduced = reducedOf(sql);
    const restored = restore(reduced, { columns: [{ column: "a", table, text: "1 + 1" }] });
    const parts = Effect.runSync(schemaParts(restored.model, { connectionDatabase: "conn" }));
    assert.deepEqual(parts.at(-1)!.path, path);
    assert.deepEqual(reducedOf(parts.map((item) => item.sql).join("\n")), reduced);
  }
});

const matrix = `
  CREATE DATABASE app;
  CREATE TABLE app.bad (a INT DEFAULT (1 + 1), b INT AS (a * 2) STORED, CONSTRAINT bad_positive CHECK (a > 0));
  CREATE TABLE app.good (a INT, b INT, FOREIGN KEY (b) REFERENCES app.bad(a));
  CREATE VIEW app.v AS SELECT a FROM app.good`;

const bad = { name: "bad", schema: "app" };

test("a table without definitions is refused, checks first, then columns in order", () => {
  const reduced = reducedOf(matrix);
  const result = restore(reduced, {});
  assert.deepEqual(summary(result), [
    ["check constraint", "app.bad.bad_positive", "no definition was read", undefined],
    ["column default", "app.bad.a", "no definition was read", undefined],
    ["generated column expression", "app.bad.b", "no definition was read", undefined],
  ]);
  assert.ok(result.refusals.every((item) => !("unit" in item)));
  assert.deepEqual(result.model, {
    ...reduced,
    tables: reduced.tables.filter((table) => table.name === "good"),
  });
});

test("identity is exact: names are not folded and unknown objects are ignored", () => {
  const reduced = reducedOf(matrix);
  const result = restore(reduced, {
    checks: [
      { name: "Bad_positive", table: bad, text: "a > 0" },
      { name: "ghost", table: bad, text: "a <" },
    ],
    columns: [
      { column: "A", table: bad, text: "1 + 1" },
      { column: "a", table: { name: "bad" }, text: "1 + 1" },
      { column: "a", table: { name: "BAD", schema: "app" }, text: "1 + 1" },
      { column: "b", table: { name: "bad", schema: "APP" }, text: "a * 2" },
      { column: "a", table: { name: "good", schema: "app" }, text: "1 +" },
    ],
  });
  assert.deepEqual(
    result.refusals.map((item) => [item.name, item.detail]),
    [
      ["app.bad.bad_positive", "no definition was read"],
      ["app.bad.a", "no definition was read"],
      ["app.bad.b", "no definition was read"],
    ],
  );
  assert.deepEqual(
    result.model.tables.map((table) => table.name),
    ["good"],
  );
});

test("a text that is not one complete expression refuses its table", () => {
  const reduced = reducedOf(matrix);
  for (const text of [
    "",
    "a <",
    "a * 2 extra",
    "_utf8mb4'a' = 'a'",
    "CHECK (a < 10)",
    "DEFAULT (1 + 1)",
  ]) {
    const result = restore(reduced, {
      checks: [{ name: "bad_positive", table: bad, text, unit: "U" }],
      columns: [
        { column: "a", table: bad, text: "1 + 1" },
        { column: "b", table: bad, text: "a * 2" },
      ],
    });
    assert.equal(result.refusals.length, 1, text);
    assert.equal(result.refusals[0]!.name, "app.bad.bad_positive", text);
    assert.equal(result.refusals[0]!.unit, "U", text);
    assert.match(result.refusals[0]!.detail, /^definition text is not one complete expression: /);
    assert.deepEqual(
      result.model.tables.map((table) => table.name),
      ["good"],
    );
  }
});

test("the last of two texts for one object wins", () => {
  const reduced = reducedOf("CREATE TABLE t (a INT DEFAULT (1 + 1))");
  const restored = restore(reduced, {
    columns: [
      { column: "a", table: t, text: "1 +" },
      { column: "a", table: t, text: "2 + 2" },
    ],
  });
  assert.deepEqual(restored.refusals, []);
  assert.deepEqual(restored.model.tables[0]!.columns[0]!.constraints, [
    { kind: "Default", properties: { expression: astOf("2 + 2") } },
  ]);
});

test("a NOW default accepts synonyms of the same precision only", () => {
  const reduced = reducedOf("CREATE TABLE t (a TIMESTAMP DEFAULT CURRENT_TIMESTAMP(3))");
  const read = (text: string) =>
    restore(reduced, { columns: [{ column: "a", table: t, text, unit: "U" }] });
  for (const text of ["CURRENT_TIMESTAMP(3)", "now(3)", "LOCALTIME(3)", "localtimestamp(3)"]) {
    assert.deepEqual(read(text).refusals, [], text);
  }
  for (const [text, detail] of [
    ["CURRENT_TIMESTAMP(2)", /^default precision 2 does not match modeled precision 3$/],
    ["CURRENT_TIMESTAMP", /^default precision 0 does not match modeled precision 3$/],
    ["1", /^default text is not a NOW default$/],
    ["(1 + 1)", /^default text is not a NOW default$/],
    ["NULL", /^default text is not a NOW default$/],
    ["NOW", /^definition text is not one complete DEFAULT operand: /],
    ["CURRENT_TIMESTAMP(7)", /^definition text is not one complete DEFAULT operand: /],
    [
      "CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP",
      /^definition text is not one complete DEFAULT operand: /,
    ],
  ] as const) {
    const result = read(text);
    assert.deepEqual(result.model.tables, [], text);
    assert.match(result.refusals[0]!.detail, detail, text);
    assert.equal(result.refusals[0]!.unit, "U", text);
  }
});

test("literal defaults and NULL default expressions are refused", () => {
  const literal = restore(reducedOf("CREATE TABLE t (a INT DEFAULT 5)"), {
    columns: [{ column: "a", table: t, text: "5", unit: "U" }],
  });
  assert.deepEqual(summary(literal), [
    ["column default", "t.a", "literal default restoration is not supported", "U"],
  ]);
  const reduced = reducedOf("CREATE TABLE t (a INT DEFAULT (1 + 1))");
  for (const text of ["NULL", "null", "(NULL)"]) {
    const result = restore(reduced, { columns: [{ column: "a", table: t, text }] });
    assert.deepEqual(
      summary(result),
      [
        [
          "column default",
          "t.a",
          "null default expression restoration is not supported",
          undefined,
        ],
      ],
      text,
    );
  }
});
