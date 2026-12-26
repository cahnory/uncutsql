// The MYF-11 internal slice: raw INFORMATION_SCHEMA.CHECK_CLAUSE and GENERATION_EXPRESSION text
// plus an explicit catalog kind restores modeled `Check` and generated-column expressions, with
// exact identity, whole-table refusal on any missing/duplicate/wrong-kind/null/malformed/
// trailing/introducer/wrong-form definition, unknown-record ignoring, input immutability and
// idempotent read-back. PD-05: only the modeled expression merges into the original properties.
// Internal only: no public export, capability or closure is claimed here.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";

import { restoreDefinitions } from "../src/extract.ts";
import type { DefinitionSource, ExtractDefinitions } from "../src/extract.ts";
import {
  canonicalDatabaseSchema,
  constraintNames,
  expression,
  fromDatabaseSchema,
  schema,
  toDatabaseSchema,
  trivia,
} from "../src/index.ts";

const schemaDocument = document(schema, trivia);
const expressionDocument = document(expression, trivia);

const defaults = {
  connection: { charset: "utf8mb4", collation: "utf8mb4_0900_ai_ci" },
  server: { charset: "utf8mb4", collation: "utf8mb4_0900_ai_ci" },
};

const modelOf = (sql: string): DatabaseSchema =>
  Effect.runSync(Effect.flatMap(schemaDocument.decode(sql), (items) => toDatabaseSchema(items)));

const canonicalOf = (sql: string): DatabaseSchema =>
  Effect.runSync(canonicalDatabaseSchema(modelOf(sql), defaults));

const restore = (model: DatabaseSchema, checks: readonly DefinitionSource[]) =>
  Effect.runSync(restoreDefinitions(model, { checks }));

const restoreAll = (model: DatabaseSchema, definitions: ExtractDefinitions) =>
  Effect.runSync(restoreDefinitions(model, definitions));

// The expression ASTs the raw texts parse to, asserted explicitly.
const aPlusOneGtTwo = {
  _tag: "BinaryExpression",
  left: {
    _tag: "BinaryExpression",
    left: { _tag: "ColumnReference", column: "a" },
    operator: "+",
    right: { _tag: "NumericLiteral", value: "1" },
  },
  operator: ">",
  right: { _tag: "NumericLiteral", value: "2" },
};
const bLtTen = {
  _tag: "BinaryExpression",
  left: { _tag: "ColumnReference", column: "b" },
  operator: "<",
  right: { _tag: "NumericLiteral", value: "10" },
};
const aGtZero = {
  _tag: "BinaryExpression",
  left: { _tag: "ColumnReference", column: "a" },
  operator: ">",
  right: { _tag: "NumericLiteral", value: "0" },
};
const aLtHundred = {
  _tag: "BinaryExpression",
  left: { _tag: "ColumnReference", column: "a" },
  operator: "<",
  right: { _tag: "NumericLiteral", value: "100" },
};
const aTimesTwo = {
  _tag: "BinaryExpression",
  left: { _tag: "ColumnReference", column: "a" },
  operator: "*",
  right: { _tag: "NumericLiteral", value: "2" },
};
const cGtZero = {
  _tag: "BinaryExpression",
  left: { _tag: "ColumnReference", column: "c" },
  operator: ">",
  right: { _tag: "NumericLiteral", value: "0" },
};

/** The exact refusal detail a text that is not one complete expression produces. */
const parseDetail = (text: string): string => {
  const result = Effect.runSync(Effect.result(expressionDocument.decode(text)));
  assert.ok(Result.isFailure(result), `${text} should not parse as one complete expression`);
  return `definition text is not one complete expression: ${result.failure.message}`;
};

test("round-trip: raw expression text restores the reduced and authored models", () => {
  const authored = modelOf(
    "CREATE TABLE t (a INT CHECK (a + 1 > 2), b INT, CONSTRAINT b_small CHECK (b < 10))",
  );
  const reduced = Effect.runSync(canonicalDatabaseSchema(authored, defaults));
  const checks: readonly DefinitionSource[] = [
    { kind: "check", name: "t_chk_1", table: { name: "t" }, text: "a + 1 > 2" },
    { kind: "check", name: "b_small", table: { name: "t" }, text: "b < 10" },
    // Unknown records are ignored, even with malformed text or shape.
    { kind: "check", name: "ghost", table: { name: "t" }, text: "a <" },
    { kind: "check", name: "t_chk_1", table: { name: "ghost" }, text: "a <" },
    { kind: "check", name: "ghost", table: null, text: null } as unknown as DefinitionSource,
  ];

  // The reduced model: checks are named table constraints whose expressions were reduced away.
  const restoredReduced = restore(reduced, checks);
  assert.deepEqual(restoredReduced.refusals, []);
  assert.notDeepEqual(restoredReduced.model, reduced);
  const restoredByName = new Map(
    restoredReduced.model.tables[0]!.constraints.map((item) => [
      item.properties["name"],
      item.properties["expression"],
    ]),
  );
  assert.deepEqual(restoredByName.get("t_chk_1"), aPlusOneGtTwo);
  assert.deepEqual(restoredByName.get("b_small"), bLtTen);
  // The restored expressions equal the authored model's constraintNames expressions.
  const authoredExpressions = new Map(
    constraintNames(authored.tables[0]!).map((named) => [
      named.name,
      named.constraint.properties["expression"],
    ]),
  );
  assert.deepEqual(restoredByName.get("t_chk_1"), authoredExpressions.get("t_chk_1"));
  assert.deepEqual(restoredByName.get("b_small"), authoredExpressions.get("b_small"));

  // Repeated restoration is idempotent.
  const repeated = restore(restoredReduced.model, checks);
  assert.deepEqual(repeated.refusals, []);
  assert.deepEqual(repeated.model, restoredReduced.model);

  // Read-back: fromDatabaseSchema succeeds, the written SQL carries both expressions, and
  // decode/replay/canonicalize deep-equals the reduced model.
  const statements = Effect.runSync(fromDatabaseSchema(restoredReduced.model));
  const text = Effect.runSync(schemaDocument.encode(statements));
  assert.ok(text.includes("CONSTRAINT t_chk_1 CHECK (a + 1 > 2)"), text);
  assert.ok(text.includes("CONSTRAINT b_small CHECK (b < 10)"), text);
  assert.deepEqual(Effect.runSync(canonicalDatabaseSchema(modelOf(text), defaults)), reduced);

  // Direct authored restoration keeps the inline column check inline and the table check at the
  // table, and adds no derived name to the originally unnamed inline check.
  const restoredAuthored = restore(authored, checks);
  assert.deepEqual(restoredAuthored.refusals, []);
  const table = restoredAuthored.model.tables[0]!;
  assert.deepEqual(table.columns[0]!.constraints, [
    { kind: "Check", properties: { expression: aPlusOneGtTwo } },
  ]);
  assert.deepEqual(table.columns[1]!.constraints, []);
  assert.deepEqual(table.constraints, [
    { kind: "Check", properties: { expression: bLtTen, name: "b_small" } },
  ]);
  assert.deepEqual(restore(restoredAuthored.model, checks).model, restoredAuthored.model);
});

// The whole-table refusal matrix fixture: app.bad has two named checks, app.good one named check
// plus a foreign key, and the model carries a namespace and a view as unrelated fields.
const matrixSql = `
CREATE DATABASE app;
CREATE TABLE app.bad (a INT, CONSTRAINT first CHECK (a > 0), CONSTRAINT second CHECK (a < 100));
CREATE TABLE app.good (a INT, CONSTRAINT good CHECK (a > 0), b INT, FOREIGN KEY (b) REFERENCES app.bad(a));
CREATE VIEW app.v AS SELECT a FROM app.good;
`;

const goodDef: DefinitionSource = {
  kind: "check",
  name: "good",
  table: { name: "good", schema: "app" },
  text: "a > 0",
  unit: "CHECK_CLAUSE",
};
const firstDef: DefinitionSource = {
  kind: "check",
  name: "first",
  table: { name: "bad", schema: "app" },
  text: "a > 0",
  unit: "CHECK_CLAUSE",
};
const secondDef = (over: Partial<DefinitionSource>): DefinitionSource => ({
  kind: "check",
  name: "second",
  table: { name: "bad", schema: "app" },
  text: "a < 100",
  unit: "CHECK_CLAUSE",
  ...over,
});

test("matrix baseline: valid definitions restore every table without refusals", () => {
  const reduced = canonicalOf(matrixSql);
  const result = restore(reduced, [goodDef, firstDef, secondDef({})]);
  assert.deepEqual(result.refusals, []);
  assert.deepEqual(
    result.model.tables.map((table) => table.identity),
    [
      { name: "bad", schema: "app" },
      { name: "good", schema: "app" },
    ],
  );
  const badExpressions = new Map(
    result.model.tables[0]!.constraints.filter((item) => item.kind === "Check").map((item) => [
      item.properties["name"],
      item.properties["expression"],
    ]),
  );
  assert.deepEqual(badExpressions.get("first"), aGtZero);
  assert.deepEqual(badExpressions.get("second"), aLtHundred);
});

const matrixCases: readonly {
  readonly checks: readonly DefinitionSource[];
  readonly detail: string;
  readonly label: string;
  readonly unit?: string;
}[] = [
  {
    checks: [goodDef, firstDef],
    detail: "no definition was read",
    label: "missing row",
  },
  {
    checks: [goodDef, firstDef, secondDef({ text: null })],
    detail: "no text was read",
    label: "null text",
    unit: "CHECK_CLAUSE",
  },
  {
    checks: [goodDef, firstDef, secondDef({ text: "a <" })],
    detail: parseDetail("a <"),
    label: "malformed text",
    unit: "CHECK_CLAUSE",
  },
  {
    checks: [goodDef, firstDef, secondDef({ kind: "column" })],
    detail: "expected check definition, found column",
    label: "wrong kind",
    unit: "CHECK_CLAUSE",
  },
  {
    checks: [goodDef, firstDef, secondDef({ text: "_utf8mb4'a' = 'a'" })],
    detail: parseDetail("_utf8mb4'a' = 'a'"),
    label: "unsupported introducer",
    unit: "CHECK_CLAUSE",
  },
  {
    checks: [goodDef, firstDef, secondDef({ text: "CHECK (a < 10)" })],
    detail: parseDetail("CHECK (a < 10)"),
    label: "full CHECK (...) form",
    unit: "CHECK_CLAUSE",
  },
  {
    checks: [goodDef, firstDef, secondDef({}), secondDef({})],
    detail: "multiple definitions were read",
    label: "duplicate row",
    unit: "CHECK_CLAUSE",
  },
];

for (const item of matrixCases) {
  test(`whole-table refusal: ${item.label} drops app.bad, keeps app.good restored`, () => {
    const reduced = canonicalOf(matrixSql);
    const snapshot = JSON.stringify(reduced);
    const result = restore(reduced, item.checks);

    // Only app.good survives, with its check expression restored; app.bad is dropped whole,
    // including its valid first check.
    assert.deepEqual(
      result.model.tables.map((table) => table.identity),
      [{ name: "good", schema: "app" }],
    );
    const good = result.model.tables[0]!;
    const goodCheck = good.constraints.find((constraint) => constraint.kind === "Check");
    assert.deepEqual(goodCheck?.properties, { expression: aGtZero, name: "good" });

    // Exactly one refusal, named app.bad.second, with the exact detail; the supplied unit is
    // copied and none is fabricated for a missing definition.
    assert.equal(result.refusals.length, 1);
    const refusal = result.refusals[0]!;
    assert.equal(refusal.category, "unsupported");
    assert.equal(refusal.kind, "check constraint");
    assert.equal(refusal.name, "app.bad.second");
    assert.equal(refusal.detail, item.detail);
    if (item.unit === undefined) {
      assert.ok(!("unit" in refusal), "no unit is fabricated for a missing definition");
    } else {
      assert.equal(refusal.unit, item.unit);
    }

    // Namespaces, views and the good table's foreign key and indexes are preserved, and the
    // input model is not mutated.
    const reducedGood = reduced.tables.find((table) => table.name === "good")!;
    assert.deepEqual(
      good.constraints.filter((constraint) => constraint.kind !== "Check"),
      reducedGood.constraints.filter((constraint) => constraint.kind !== "Check"),
    );
    assert.deepEqual(good.indexes, reducedGood.indexes);
    assert.deepEqual(result.model.namespaces, reduced.namespaces);
    assert.deepEqual(result.model.views, reduced.views);
    assert.equal(JSON.stringify(reduced), snapshot);
  });
}

test("exact identity: a case-variant table identity is not fuzzy matched", () => {
  const reduced = canonicalOf(matrixSql);
  for (const table of [
    { name: "BAD", schema: "app" },
    { name: "bad", schema: "APP" },
  ]) {
    const result = restore(reduced, [goodDef, firstDef, secondDef({ table })]);
    assert.deepEqual(
      result.model.tables.map((item) => item.identity),
      [{ name: "good", schema: "app" }],
    );
    assert.equal(result.refusals.length, 1);
    assert.equal(result.refusals[0]!.name, "app.bad.second");
    assert.equal(result.refusals[0]!.detail, "no definition was read");
    assert.ok(!("unit" in result.refusals[0]!));
  }
});

test("exact identity: a case-variant constraint name is not fuzzy matched", () => {
  const reduced = canonicalOf(matrixSql);
  const result = restore(reduced, [goodDef, firstDef, secondDef({ name: "Second" })]);
  assert.deepEqual(
    result.model.tables.map((table) => table.identity),
    [{ name: "good", schema: "app" }],
  );
  assert.equal(result.refusals.length, 1);
  assert.equal(result.refusals[0]!.name, "app.bad.second");
  assert.equal(result.refusals[0]!.detail, "no definition was read");
});

test("round-trip: raw check and generated text restore the reduced and authored models", () => {
  const authored = modelOf(
    "CREATE TABLE t (a INT, b INT AS (a*2) STORED, c INT, CONSTRAINT c_positive CHECK (c > 0))",
  );
  const reduced = Effect.runSync(canonicalDatabaseSchema(authored, defaults));
  const definitions: ExtractDefinitions = {
    checks: [
      { kind: "check", name: "c_positive", table: { name: "t" }, text: "c > 0" },
      // A column name in the checks collection is an unknown check record: ignored, so the
      // separate passes cannot collide with the generated column of the same name.
      { kind: "check", name: "b", table: { name: "t" }, text: "a <" },
    ],
    generated: [
      { kind: "generated", name: "b", table: { name: "t" }, text: "a * 2" },
      // A check name in the generated collection is an unknown column record: ignored.
      { kind: "generated", name: "c_positive", table: { name: "t" }, text: "a <" },
      // Unknown generated records are ignored, even with malformed text or shape.
      { kind: "generated", name: "ghost", table: { name: "t" }, text: "a <" },
      { kind: "generated", name: "ghost", table: null, text: null } as unknown as DefinitionSource,
    ],
  };

  // The reduced model keeps only the generated storage and the check name.
  const restored = restoreAll(reduced, definitions);
  assert.deepEqual(restored.refusals, []);
  assert.notDeepEqual(restored.model, reduced);
  const table = restored.model.tables[0]!;
  assert.deepEqual(table.columns[1]!.constraints, [
    { kind: "Generated", properties: { expression: aTimesTwo, storage: "STORED" } },
  ]);
  assert.deepEqual(table.constraints, [
    { kind: "Check", properties: { expression: cGtZero, name: "c_positive" } },
  ]);

  // Repeated restoration is idempotent.
  const repeated = restoreAll(restored.model, definitions);
  assert.deepEqual(repeated.refusals, []);
  assert.deepEqual(repeated.model, restored.model);

  // Read-back: fromDatabaseSchema succeeds, the written SQL carries both expressions, and
  // decode/replay/canonicalize deep-equals the reduced model.
  const statements = Effect.runSync(fromDatabaseSchema(restored.model));
  const text = Effect.runSync(schemaDocument.encode(statements));
  assert.ok(text.includes("GENERATED ALWAYS AS (a * 2) STORED"), text);
  assert.ok(text.includes("CONSTRAINT c_positive CHECK (c > 0)"), text);
  assert.deepEqual(Effect.runSync(canonicalDatabaseSchema(modelOf(text), defaults)), reduced);

  // Direct authored restoration keeps the generated constraint inline with its storage and the
  // check at the table.
  const restoredAuthored = restoreAll(authored, definitions);
  assert.deepEqual(restoredAuthored.refusals, []);
  const authoredTable = restoredAuthored.model.tables[0]!;
  assert.deepEqual(authoredTable.columns[1]!.constraints, [
    { kind: "Generated", properties: { expression: aTimesTwo, storage: "STORED" } },
  ]);
  assert.deepEqual(authoredTable.constraints, [
    { kind: "Check", properties: { expression: cGtZero, name: "c_positive" } },
  ]);
  assert.deepEqual(restoreAll(restoredAuthored.model, definitions).model, restoredAuthored.model);
});

// The generated whole-table matrix fixture: app.bad and app.good each have a generated column
// and a named check; app.good also carries a foreign key, and the model a namespace and a view.
const generatedMatrixSql = `
CREATE DATABASE app;
CREATE TABLE app.bad (a INT, b INT AS (a * 2) STORED, c INT, CONSTRAINT bad_positive CHECK (c > 0));
CREATE TABLE app.good (a INT, b INT AS (a * 2) STORED, c INT, d INT, CONSTRAINT good_positive CHECK (c > 0), FOREIGN KEY (d) REFERENCES app.bad(a));
CREATE VIEW app.v AS SELECT a FROM app.good;
`;

const goodCheckDef: DefinitionSource = {
  kind: "check",
  name: "good_positive",
  table: { name: "good", schema: "app" },
  text: "c > 0",
  unit: "CHECK_CLAUSE",
};
const badCheckDef: DefinitionSource = {
  kind: "check",
  name: "bad_positive",
  table: { name: "bad", schema: "app" },
  text: "c > 0",
  unit: "CHECK_CLAUSE",
};
const goodGeneratedDef: DefinitionSource = {
  kind: "generated",
  name: "b",
  table: { name: "good", schema: "app" },
  text: "a * 2",
  unit: "GENERATION_EXPRESSION",
};
const badGeneratedDef = (over: Partial<DefinitionSource>): DefinitionSource => ({
  kind: "generated",
  name: "b",
  table: { name: "bad", schema: "app" },
  text: "a * 2",
  unit: "GENERATION_EXPRESSION",
  ...over,
});

test("generated matrix baseline: valid definitions restore every table without refusals", () => {
  const reduced = canonicalOf(generatedMatrixSql);
  const result = restoreAll(reduced, {
    checks: [goodCheckDef, badCheckDef],
    generated: [goodGeneratedDef, badGeneratedDef({})],
  });
  assert.deepEqual(result.refusals, []);
  assert.deepEqual(
    result.model.tables.map((table) => table.identity),
    [
      { name: "bad", schema: "app" },
      { name: "good", schema: "app" },
    ],
  );
  const bad = result.model.tables[0]!;
  assert.deepEqual(bad.columns[1]!.constraints, [
    { kind: "Generated", properties: { expression: aTimesTwo, storage: "STORED" } },
  ]);
  assert.deepEqual(bad.constraints, [
    { kind: "Check", properties: { expression: cGtZero, name: "bad_positive" } },
  ]);
});

const generatedMatrixCases: readonly {
  readonly definitions: ExtractDefinitions;
  readonly detail: string;
  readonly label: string;
  readonly unit?: string;
}[] = [
  {
    definitions: { checks: [goodCheckDef, badCheckDef], generated: [goodGeneratedDef] },
    detail: "no definition was read",
    label: "missing row",
  },
  {
    definitions: {
      checks: [goodCheckDef, badCheckDef],
      generated: [goodGeneratedDef, badGeneratedDef({}), badGeneratedDef({})],
    },
    detail: "multiple definitions were read",
    label: "duplicate row",
    unit: "GENERATION_EXPRESSION",
  },
  {
    definitions: {
      checks: [goodCheckDef, badCheckDef],
      generated: [goodGeneratedDef, badGeneratedDef({ kind: "check" })],
    },
    detail: "expected generated definition, found check",
    label: "wrong kind",
    unit: "GENERATION_EXPRESSION",
  },
  {
    definitions: {
      checks: [goodCheckDef, badCheckDef],
      generated: [goodGeneratedDef, badGeneratedDef({ text: null })],
    },
    detail: "no text was read",
    label: "null text",
    unit: "GENERATION_EXPRESSION",
  },
  {
    definitions: {
      checks: [goodCheckDef, badCheckDef],
      generated: [goodGeneratedDef, badGeneratedDef({ text: "a *" })],
    },
    detail: parseDetail("a *"),
    label: "malformed text",
    unit: "GENERATION_EXPRESSION",
  },
  {
    definitions: {
      checks: [goodCheckDef, badCheckDef],
      generated: [goodGeneratedDef, badGeneratedDef({ text: "a * 2 extra" })],
    },
    detail: parseDetail("a * 2 extra"),
    label: "trailing text",
    unit: "GENERATION_EXPRESSION",
  },
  {
    definitions: {
      checks: [goodCheckDef, badCheckDef],
      generated: [goodGeneratedDef, badGeneratedDef({ text: "_utf8mb4'a' = 'a'" })],
    },
    detail: parseDetail("_utf8mb4'a' = 'a'"),
    label: "unsupported introducer",
    unit: "GENERATION_EXPRESSION",
  },
  {
    definitions: {
      checks: [goodCheckDef, badCheckDef],
      generated: [goodGeneratedDef, badGeneratedDef({ table: { name: "BAD", schema: "app" } })],
    },
    detail: "no definition was read",
    label: "case-variant table",
  },
  {
    definitions: {
      checks: [goodCheckDef, badCheckDef],
      generated: [goodGeneratedDef, badGeneratedDef({ name: "B" })],
    },
    detail: "no definition was read",
    label: "case-variant column",
  },
];

for (const item of generatedMatrixCases) {
  test(`generated whole-table refusal: ${item.label} drops app.bad, keeps app.good restored`, () => {
    const reduced = canonicalOf(generatedMatrixSql);
    const snapshot = JSON.stringify(reduced);
    const result = restoreAll(reduced, item.definitions);

    // Only app.good survives, with its check and generated expressions restored; app.bad is
    // dropped whole, including its valid check.
    assert.deepEqual(
      result.model.tables.map((table) => table.identity),
      [{ name: "good", schema: "app" }],
    );
    const good = result.model.tables[0]!;
    const reducedGood = reduced.tables.find((table) => table.name === "good")!;
    assert.deepEqual(good.identity, reducedGood.identity);
    assert.deepEqual(good.options, reducedGood.options);
    assert.deepEqual(
      good.columns.filter((column) => column.name !== "b"),
      reducedGood.columns.filter((column) => column.name !== "b"),
    );
    assert.deepEqual(good.columns[1]!.constraints, [
      { kind: "Generated", properties: { expression: aTimesTwo, storage: "STORED" } },
    ]);
    const goodCheck = good.constraints.find((constraint) => constraint.kind === "Check");
    assert.deepEqual(goodCheck?.properties, { expression: cGtZero, name: "good_positive" });
    assert.deepEqual(
      good.constraints.filter((constraint) => constraint.kind !== "Check"),
      reducedGood.constraints.filter((constraint) => constraint.kind !== "Check"),
    );
    assert.deepEqual(good.indexes, reducedGood.indexes);

    // Exactly one generated refusal, named app.bad.b, with the exact detail; the supplied unit
    // is copied and none is fabricated for a missing definition.
    assert.equal(result.refusals.length, 1);
    const refusal = result.refusals[0]!;
    assert.equal(refusal.category, "unsupported");
    assert.equal(refusal.kind, "generated column expression");
    assert.equal(refusal.name, "app.bad.b");
    assert.equal(refusal.detail, item.detail);
    if (item.unit === undefined) {
      assert.ok(!("unit" in refusal), "no unit is fabricated for a missing definition");
    } else {
      assert.equal(refusal.unit, item.unit);
    }

    // Namespaces, views and unrelated fields are preserved, and the input model is not mutated.
    assert.deepEqual(result.model.namespaces, reduced.namespaces);
    assert.deepEqual(result.model.views, reduced.views);
    assert.equal(JSON.stringify(reduced), snapshot);
  });
}
