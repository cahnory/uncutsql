// The MYF-11 internal slice: raw INFORMATION_SCHEMA.CHECK_CLAUSE, GENERATION_EXPRESSION and
// COLUMN_DEFAULT text plus an explicit catalog kind restores modeled `Check`, generated-column
// and column-`Default` expressions, with exact identity, whole-table refusal on any
// missing/duplicate/wrong-kind/null/malformed/trailing/introducer/wrong-form definition,
// unknown-record ignoring, input immutability and idempotent read-back. PD-05: only the modeled
// expression merges into the original properties. The default pass activates exactly when
// `defaults` is supplied; expression NULL is refused AST-based and literals are always refused.
// Internal only: no public export, capability, live-catalog or closure claim is made here.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type {
  DatabaseColumn,
  DatabaseSchema,
  DatabaseTable,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";

import { restoreDefinitions } from "../src/extract.ts";
import type { DefinitionSource, ExtractDefinitions } from "../src/extract.ts";
import {
  canonicalDatabaseSchema,
  columnAttribute,
  constraintNames,
  expression,
  fromDatabaseSchema,
  schema,
  toDatabaseSchema,
  trivia,
} from "../src/index.ts";
import { schemaParts } from "../src/schema-parts.ts";

const schemaDocument = document(schema, trivia);
const expressionDocument = document(expression, trivia);
const columnAttributeDocument = document(columnAttribute, trivia);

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

const partsOf = (model: DatabaseSchema, connectionDatabase: string) =>
  Effect.runSync(schemaParts(model, { connectionDatabase }));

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

/** The exact refusal detail a NOW operand that fails the synthetic DEFAULT envelope produces. */
const nowParseDetail = (text: string): string => {
  const result = Effect.runSync(Effect.result(columnAttributeDocument.decode(`DEFAULT ${text}`)));
  assert.ok(Result.isFailure(result), `DEFAULT ${text} should not parse as one column attribute`);
  return `definition text is not one complete DEFAULT operand: ${result.failure.message}`;
};

const onePlusOne = {
  _tag: "BinaryExpression",
  left: { _tag: "NumericLiteral", value: "1" },
  operator: "+",
  right: { _tag: "NumericLiteral", value: "1" },
};

/** Hand-built model helpers for form-detection and activation cases (not writer-valid fixtures). */
const handColumn = (
  name: string,
  constraints: readonly { kind: string; properties: Record<string, SchemaValue> }[],
): DatabaseColumn => ({
  constraints: constraints as never,
  dataType: { name: "int" },
  key: name,
  name,
});

const handTable = (
  identity: TableIdentity,
  name: string,
  columns: readonly DatabaseColumn[],
): DatabaseTable => ({
  columns,
  constraints: [],
  identity,
  name,
  options: {},
});

const handModel = (tables: readonly DatabaseTable[]): DatabaseSchema => ({
  namespaces: [],
  tables,
});

const handDefault = (properties: Record<string, SchemaValue>) => ({
  kind: "Default",
  properties,
});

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

// ---------------------------------------------------------------------------
// PD-28 column DEFAULT restoration: expression, NOW and literal forms.
// ---------------------------------------------------------------------------

test("legacy: defaults absent and explicitly undefined preserve every pre-slice result", () => {
  const reduced = canonicalOf(
    "CREATE TABLE t (a INT DEFAULT (1 + 1), b TIMESTAMP DEFAULT CURRENT_TIMESTAMP(3), c INT DEFAULT 5)",
  );
  const snapshot = JSON.stringify(reduced);
  const absent = restoreAll(reduced, {});
  const explicitUndefined = restoreAll(reduced, { defaults: undefined });
  assert.deepEqual(absent.refusals, []);
  assert.deepEqual(explicitUndefined, absent);
  // Reduced default forms are retained untouched when the pass is not activated.
  assert.deepEqual(absent.model, reduced);
  assert.equal(JSON.stringify(reduced), snapshot);
  // Legacy CHECK/generated results are preserved identically when defaults is absent.
  const combined = canonicalOf(
    "CREATE TABLE t (a INT DEFAULT (1 + 1), b INT AS (a * 2) STORED, CONSTRAINT b_small CHECK (b < 10))",
  );
  const definitions: ExtractDefinitions = {
    checks: [{ kind: "check", name: "b_small", table: { name: "t" }, text: "b < 10" }],
    generated: [{ kind: "generated", name: "b", table: { name: "t" }, text: "a * 2" }],
  };
  const withoutDefaults = restoreAll(combined, definitions);
  const withUndefined = restoreAll(combined, { ...definitions, defaults: undefined });
  assert.deepEqual(withUndefined, withoutDefaults);
  assert.deepEqual(withoutDefaults.refusals, []);
  // The check and generated expressions restored; the reduced default form retained untouched.
  const table = withoutDefaults.model.tables[0]!;
  assert.deepEqual(table.constraints, [
    { kind: "Check", properties: { expression: bLtTen, name: "b_small" } },
  ]);
  assert.deepEqual(table.columns[1]!.constraints, [
    { kind: "Generated", properties: { expression: aTimesTwo, storage: "STORED" } },
  ]);
  assert.deepEqual(table.columns[0]!.constraints, [
    { kind: "Default", properties: { expression: null } },
  ]);
});

test("defaults round trip: reduced refused by the writer, restored exactly, idempotent, read-back", () => {
  const authored = modelOf(
    "CREATE TABLE t (a INT DEFAULT (1 + 1), b TIMESTAMP DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3), e INT)",
  );
  const reduced = Effect.runSync(canonicalDatabaseSchema(authored, defaults));
  // The reduced model keeps {expression:null} and the writable {now:3} with its ON UPDATE.
  assert.deepEqual(reduced.tables[0]!.columns[0]!.constraints, [
    { kind: "Default", properties: { expression: null } },
  ]);
  assert.deepEqual(reduced.tables[0]!.columns[1]!.constraints, [
    { kind: "Default", properties: { now: 3 } },
    { kind: "OnUpdate", properties: { now: 3 } },
  ]);
  // The writer refuses the reduced model specifically for the reduced Default.
  const refused = Effect.runSync(Effect.result(fromDatabaseSchema(reduced)));
  assert.ok(Result.isFailure(refused));
  assert.ok(
    (refused.failure as Error).message.includes("Column a has a Default constraint unsupported"),
    (refused.failure as Error).message,
  );
  const definitions: ExtractDefinitions = {
    defaults: [
      {
        kind: "default-expression",
        name: "a",
        table: { name: "t" },
        text: "1 + 1",
        unit: "COLUMN_DEFAULT",
      },
      {
        kind: "default-now",
        name: "b",
        table: { name: "t" },
        text: "CURRENT_TIMESTAMP(3)",
        unit: "COLUMN_DEFAULT",
      },
    ],
  };
  const modelSnapshot = JSON.stringify(reduced);
  const definitionsSnapshot = JSON.stringify(definitions);
  const restored = restoreAll(reduced, definitions);
  assert.deepEqual(restored.refusals, []);
  assert.notDeepEqual(restored.model, reduced);
  // Exact expression AST, exact fsp, and the independent ON UPDATE preserved.
  assert.deepEqual(restored.model.tables[0]!.columns[0]!.constraints, [
    { kind: "Default", properties: { expression: onePlusOne } },
  ]);
  assert.deepEqual(restored.model.tables[0]!.columns[1]!.constraints, [
    { kind: "Default", properties: { now: 3 } },
    { kind: "OnUpdate", properties: { now: 3 } },
  ]);
  // Idempotent read-back.
  assert.deepEqual(restoreAll(restored.model, definitions), restored);
  // Inputs are not mutated.
  assert.equal(JSON.stringify(reduced), modelSnapshot);
  assert.equal(JSON.stringify(definitions), definitionsSnapshot);
  // The writer and schemaParts succeed on the fully restored model only.
  const statements = Effect.runSync(fromDatabaseSchema(restored.model));
  const sql = Effect.runSync(schemaDocument.encode(statements));
  assert.ok(sql.includes("DEFAULT (1 + 1)"), sql);
  assert.ok(sql.includes("DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)"), sql);
  const written = partsOf(restored.model, "conn");
  assert.deepEqual(
    written.map((item) => item.path),
    [["2-tables", "conn", "t"]],
  );
  // Joined canonical read-back equals the reduced model.
  const replayed = modelOf(written.map((item) => item.sql).join("\n"));
  assert.deepEqual(Effect.runSync(canonicalDatabaseSchema(replayed, defaults)), reduced);
});

test("combined CHECK/generated/default: exact AST, storage, OnUpdate, SQL and input preservation", () => {
  const authored = modelOf(`
CREATE DATABASE app;
CREATE TABLE app.t (
  a INT,
  b INT AS (a * 2) STORED,
  c INT DEFAULT (1 + 1),
  d TIMESTAMP DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  CONSTRAINT c_positive CHECK (c > 0)
);
`);
  const reduced = Effect.runSync(canonicalDatabaseSchema(authored, defaults));
  const definitions: ExtractDefinitions = {
    checks: [
      { kind: "check", name: "c_positive", table: { name: "t", schema: "app" }, text: "c > 0" },
      // A column name in the checks collection is an unknown check record: ignored.
      { kind: "check", name: "c", table: { name: "t", schema: "app" }, text: "1 +" },
    ],
    defaults: [
      {
        kind: "default-expression",
        name: "c",
        table: { name: "t", schema: "app" },
        text: "1 + 1",
      },
      {
        kind: "default-now",
        name: "d",
        table: { name: "t", schema: "app" },
        text: "CURRENT_TIMESTAMP(3)",
      },
      // A check name in the defaults collection is an unknown column record: ignored.
      {
        kind: "default-expression",
        name: "c_positive",
        table: { name: "t", schema: "app" },
        text: "1 +",
      },
      // A column with no modeled Default is an unknown default record: ignored.
      { kind: "default-now", name: "b", table: { name: "t", schema: "app" }, text: "NOW()" },
    ],
    generated: [
      { kind: "generated", name: "b", table: { name: "t", schema: "app" }, text: "a * 2" },
      // A check name in the generated collection is an unknown column record: ignored.
      { kind: "generated", name: "c_positive", table: { name: "t", schema: "app" }, text: "1 +" },
    ],
  };
  const modelSnapshot = JSON.stringify(reduced);
  const definitionsSnapshot = JSON.stringify(definitions);
  const restored = restoreAll(reduced, definitions);
  assert.deepEqual(restored.refusals, []);
  const table = restored.model.tables[0]!;
  assert.deepEqual(table.columns[1]!.constraints, [
    { kind: "Generated", properties: { expression: aTimesTwo, storage: "STORED" } },
  ]);
  assert.deepEqual(table.columns[2]!.constraints, [
    { kind: "Default", properties: { expression: onePlusOne } },
  ]);
  assert.deepEqual(table.columns[3]!.constraints, [
    { kind: "Default", properties: { now: 3 } },
    { kind: "OnUpdate", properties: { now: 3 } },
  ]);
  assert.deepEqual(table.constraints, [
    { kind: "Check", properties: { expression: cGtZero, name: "c_positive" } },
  ]);
  const statements = Effect.runSync(fromDatabaseSchema(restored.model));
  const sql = Effect.runSync(schemaDocument.encode(statements));
  assert.ok(sql.includes("CONSTRAINT c_positive CHECK (c > 0)"), sql);
  assert.ok(sql.includes("GENERATED ALWAYS AS (a * 2) STORED"), sql);
  // The expression default keeps its parentheses; it is not collapsed to a bare literal form.
  assert.ok(sql.includes("DEFAULT (1 + 1)"), sql);
  assert.ok(!sql.includes("DEFAULT 1 + 1"), sql);
  assert.ok(sql.includes("DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)"), sql);
  // Canonical replay equals the reduced model and formatting is a fixed point.
  const written = partsOf(restored.model, "conn");
  const replayed = modelOf(written.map((item) => item.sql).join("\n"));
  assert.deepEqual(Effect.runSync(canonicalDatabaseSchema(replayed, defaults)), reduced);
  assert.deepEqual(partsOf(replayed, "conn"), written);
  assert.equal(JSON.stringify(reduced), modelSnapshot);
  assert.equal(JSON.stringify(definitions), definitionsSnapshot);
});

test("schemaParts composition: qualified and unqualified paths, connection changes path only", () => {
  const definitions: ExtractDefinitions = {
    defaults: [
      { kind: "default-expression", name: "a", table: { name: "t" }, text: "1 + 1" },
      {
        kind: "default-now",
        name: "b",
        table: { name: "t" },
        text: "CURRENT_TIMESTAMP(3)",
      },
    ],
  };
  const unqualified = canonicalOf(
    "CREATE TABLE t (a INT DEFAULT (1 + 1), b TIMESTAMP DEFAULT CURRENT_TIMESTAMP(3), e INT)",
  );
  const restored = restoreAll(unqualified, definitions);
  assert.deepEqual(restored.refusals, []);
  // Unqualified: the connection database substitutes into the path only.
  const first = partsOf(restored.model, "conn");
  const second = partsOf(restored.model, "other");
  assert.deepEqual(
    first.map((item) => item.path),
    [["2-tables", "conn", "t"]],
  );
  assert.deepEqual(
    second.map((item) => item.path),
    [["2-tables", "other", "t"]],
  );
  assert.equal(first[0]!.name, "t");
  assert.equal(second[0]!.name, "t");
  assert.equal(first[0]!.sql, second[0]!.sql);
  assert.ok(first[0]!.sql.includes("CREATE TABLE t ("), first[0]!.sql);
  assert.ok(!first[0]!.sql.includes("CREATE TABLE conn.t"), first[0]!.sql);
  // Qualified: the written qualifier wins and the connection name changes nothing.
  const qualifiedDefinitions: ExtractDefinitions = {
    defaults: [
      {
        kind: "default-expression",
        name: "a",
        table: { name: "t", schema: "app" },
        text: "1 + 1",
      },
    ],
  };
  const qualified = canonicalOf("CREATE DATABASE app; CREATE TABLE app.t (a INT DEFAULT (1 + 1));");
  const restoredQualified = restoreAll(qualified, qualifiedDefinitions);
  assert.deepEqual(restoredQualified.refusals, []);
  const qualifiedFirst = partsOf(restoredQualified.model, "conn");
  const qualifiedSecond = partsOf(restoredQualified.model, "other");
  assert.deepEqual(
    qualifiedFirst.map((item) => item.path),
    [
      ["0-databases", "app", "database"],
      ["2-tables", "app", "t"],
    ],
  );
  assert.deepEqual(
    qualifiedSecond.map((item) => item.path),
    qualifiedFirst.map((item) => item.path),
  );
  const tablePart = qualifiedFirst.find((item) => item.path[0] === "2-tables")!;
  assert.equal(tablePart.name, "app.t");
  assert.ok(tablePart.sql.includes("CREATE TABLE app.t ("), tablePart.sql);
  assert.ok(tablePart.sql.includes("DEFAULT (1 + 1)"), tablePart.sql);
  // Joined parts replay to the reduced model in both cases.
  assert.deepEqual(
    Effect.runSync(
      canonicalDatabaseSchema(modelOf(qualifiedFirst.map((item) => item.sql).join("\n")), defaults),
    ),
    qualified,
  );
  assert.deepEqual(
    Effect.runSync(
      canonicalDatabaseSchema(modelOf(first.map((item) => item.sql).join("\n")), defaults),
    ),
    unqualified,
  );
});

test("default identity: exact case-sensitive matching, no fallback or folding", () => {
  const qualified = canonicalOf("CREATE DATABASE app; CREATE TABLE app.t (a INT DEFAULT (1 + 1));");
  const source = (over: Partial<DefinitionSource>): DefinitionSource => ({
    kind: "default-expression",
    name: "a",
    table: { name: "t", schema: "app" },
    text: "1 + 1",
    ...over,
  });
  // The exact qualified source restores.
  const exact = restoreAll(qualified, { defaults: [source({})] });
  assert.deepEqual(exact.refusals, []);
  // Each inexact identity is an unknown record plus a missing-source refusal on the model.
  const cases: readonly { label: string; name: string; source: DefinitionSource }[] = [
    {
      label: "unqualified source on qualified model",
      name: "app.t.a",
      source: source({ table: { name: "t" } }),
    },
    {
      label: "case-variant schema",
      name: "app.t.a",
      source: source({ table: { name: "t", schema: "APP" } }),
    },
    {
      label: "case-variant table",
      name: "app.t.a",
      source: source({ table: { name: "T", schema: "app" } }),
    },
    { label: "case-variant column", name: "app.t.a", source: source({ name: "A" }) },
  ];
  for (const item of cases) {
    const snapshot = JSON.stringify(qualified);
    const result = restoreAll(qualified, { defaults: [item.source] });
    assert.deepEqual(result.model.tables, [], `${item.label}: the whole table is omitted`);
    assert.equal(result.refusals.length, 1, item.label);
    assert.equal(result.refusals[0]!.kind, "column default", item.label);
    assert.equal(result.refusals[0]!.name, item.name, item.label);
    assert.equal(result.refusals[0]!.detail, "no definition was read", item.label);
    assert.ok(!("unit" in result.refusals[0]!), item.label);
    assert.equal(JSON.stringify(qualified), snapshot, item.label);
  }
  // The inverse: an unqualified model with a qualified source is likewise missing.
  const unqualified = canonicalOf("CREATE TABLE t (a INT DEFAULT (1 + 1));");
  const inverse = restoreAll(unqualified, { defaults: [source({})] });
  assert.deepEqual(inverse.model.tables, []);
  assert.equal(inverse.refusals.length, 1);
  assert.equal(inverse.refusals[0]!.name, "t.a");
  assert.equal(inverse.refusals[0]!.detail, "no definition was read");
});

// The default expression refusal matrix fixture: app.bad and app.good each carry a named check,
// a STORED generated column and an expression default; app.good also carries a foreign key, and
// the model a namespace and a view as unrelated fields.
const defaultMatrixSql = `
CREATE DATABASE app;
CREATE TABLE app.bad (a INT DEFAULT (1 + 1), b INT AS (a * 2) STORED, CONSTRAINT bad_positive CHECK (a > 0));
CREATE TABLE app.good (a INT DEFAULT (1 + 1), b INT AS (a * 2) STORED, c INT, d INT, CONSTRAINT good_positive CHECK (a > 0), FOREIGN KEY (d) REFERENCES app.bad(a));
CREATE VIEW app.v AS SELECT a FROM app.good;
`;

const dmBadCheck: DefinitionSource = {
  kind: "check",
  name: "bad_positive",
  table: { name: "bad", schema: "app" },
  text: "a > 0",
  unit: "CHECK_CLAUSE",
};
const dmGoodCheck: DefinitionSource = {
  kind: "check",
  name: "good_positive",
  table: { name: "good", schema: "app" },
  text: "a > 0",
  unit: "CHECK_CLAUSE",
};
const dmBadGenerated: DefinitionSource = {
  kind: "generated",
  name: "b",
  table: { name: "bad", schema: "app" },
  text: "a * 2",
  unit: "GENERATION_EXPRESSION",
};
const dmGoodGenerated: DefinitionSource = {
  kind: "generated",
  name: "b",
  table: { name: "good", schema: "app" },
  text: "a * 2",
  unit: "GENERATION_EXPRESSION",
};
const dmGoodDefault: DefinitionSource = {
  kind: "default-expression",
  name: "a",
  table: { name: "good", schema: "app" },
  text: "1 + 1",
  unit: "COLUMN_DEFAULT",
};
const dmBadDefault = (over: Partial<DefinitionSource>): DefinitionSource => ({
  kind: "default-expression",
  name: "a",
  table: { name: "bad", schema: "app" },
  text: "1 + 1",
  unit: "COLUMN_DEFAULT",
  ...over,
});

const defaultMatrixDefinitions = (defaults: readonly DefinitionSource[]): ExtractDefinitions => ({
  checks: [dmBadCheck, dmGoodCheck],
  defaults,
  generated: [dmBadGenerated, dmGoodGenerated],
});

test("default matrix baseline: valid definitions restore every table without refusals", () => {
  const reduced = canonicalOf(defaultMatrixSql);
  const result = restoreAll(reduced, defaultMatrixDefinitions([dmBadDefault({}), dmGoodDefault]));
  assert.deepEqual(result.refusals, []);
  assert.deepEqual(
    result.model.tables.map((table) => table.identity),
    [
      { name: "bad", schema: "app" },
      { name: "good", schema: "app" },
    ],
  );
  const bad = result.model.tables[0]!;
  assert.deepEqual(bad.columns[0]!.constraints, [
    { kind: "Default", properties: { expression: onePlusOne } },
  ]);
  assert.deepEqual(bad.columns[1]!.constraints, [
    { kind: "Generated", properties: { expression: aTimesTwo, storage: "STORED" } },
  ]);
  assert.deepEqual(bad.constraints, [
    { kind: "Check", properties: { expression: aGtZero, name: "bad_positive" } },
  ]);
});

const defaultExpressionCases: readonly {
  readonly defaults: readonly DefinitionSource[];
  readonly detail: string;
  readonly label: string;
  readonly unit?: string;
}[] = [
  {
    defaults: [dmGoodDefault],
    detail: "no definition was read",
    label: "missing row",
  },
  {
    defaults: [dmGoodDefault, dmBadDefault({}), dmBadDefault({})],
    detail: "multiple definitions were read",
    label: "duplicate row",
    unit: "COLUMN_DEFAULT",
  },
  {
    defaults: [dmGoodDefault, dmBadDefault({ kind: "default-now" })],
    detail: "expected default-expression definition, found default-now",
    label: "wrong kind",
    unit: "COLUMN_DEFAULT",
  },
  {
    defaults: [dmGoodDefault, dmBadDefault({ text: null })],
    detail: "no text was read",
    label: "null text",
    unit: "COLUMN_DEFAULT",
  },
  {
    defaults: [dmGoodDefault, dmBadDefault({ text: "" })],
    detail: parseDetail(""),
    label: "empty text",
    unit: "COLUMN_DEFAULT",
  },
  {
    defaults: [dmGoodDefault, dmBadDefault({ text: "1 +" })],
    detail: parseDetail("1 +"),
    label: "malformed text",
    unit: "COLUMN_DEFAULT",
  },
  {
    defaults: [dmGoodDefault, dmBadDefault({ text: "1 + 1 extra" })],
    detail: parseDetail("1 + 1 extra"),
    label: "trailing text",
    unit: "COLUMN_DEFAULT",
  },
  {
    defaults: [dmGoodDefault, dmBadDefault({ text: "_utf8mb4'1'" })],
    detail: parseDetail("_utf8mb4'1'"),
    label: "unsupported introducer",
    unit: "COLUMN_DEFAULT",
  },
  {
    defaults: [dmGoodDefault, dmBadDefault({ text: "DEFAULT (1 + 1)" })],
    detail: parseDetail("DEFAULT (1 + 1)"),
    label: "full DEFAULT wrapper",
    unit: "COLUMN_DEFAULT",
  },
  {
    defaults: [dmGoodDefault, dmBadDefault({ text: "a INT DEFAULT (1 + 1)" })],
    detail: parseDetail("a INT DEFAULT (1 + 1)"),
    label: "full column definition",
    unit: "COLUMN_DEFAULT",
  },
  {
    defaults: [dmGoodDefault, dmBadDefault({ text: "CREATE TABLE t (a INT)" })],
    detail: parseDetail("CREATE TABLE t (a INT)"),
    label: "SHOW CREATE statement",
    unit: "COLUMN_DEFAULT",
  },
  {
    defaults: [dmGoodDefault, dmBadDefault({ name: "A" })],
    detail: "no definition was read",
    label: "case-variant column identity",
  },
];

for (const item of defaultExpressionCases) {
  test(`default expression refusal: ${item.label} drops app.bad, keeps app.good restored`, () => {
    const reduced = canonicalOf(defaultMatrixSql);
    const snapshot = JSON.stringify(reduced);
    const result = restoreAll(reduced, defaultMatrixDefinitions(item.defaults));

    // Only app.good survives, fully restored; app.bad is dropped whole, including its valid
    // check and generated column.
    assert.deepEqual(
      result.model.tables.map((table) => table.identity),
      [{ name: "good", schema: "app" }],
    );
    const good = result.model.tables[0]!;
    const reducedGood = reduced.tables.find((table) => table.name === "good")!;
    assert.deepEqual(good.columns[0]!.constraints, [
      { kind: "Default", properties: { expression: onePlusOne } },
    ]);
    assert.deepEqual(good.columns[1]!.constraints, [
      { kind: "Generated", properties: { expression: aTimesTwo, storage: "STORED" } },
    ]);
    assert.deepEqual(good.constraints.find((item) => item.kind === "Check")?.properties, {
      expression: aGtZero,
      name: "good_positive",
    });
    assert.deepEqual(
      good.constraints.filter((item) => item.kind !== "Check"),
      reducedGood.constraints.filter((item) => item.kind !== "Check"),
    );
    assert.deepEqual(good.indexes, reducedGood.indexes);

    // Exactly one column-default refusal, named app.bad.a, with the exact detail; the supplied
    // unit is copied and none is fabricated for a missing definition.
    assert.equal(result.refusals.length, 1);
    const refusal = result.refusals[0]!;
    assert.equal(refusal.category, "unsupported");
    assert.equal(refusal.kind, "column default");
    assert.equal(refusal.name, "app.bad.a");
    assert.equal(refusal.detail, item.detail);
    if (item.unit === undefined) {
      assert.ok(!("unit" in refusal), "no unit is fabricated for a missing definition");
    } else {
      assert.equal(refusal.unit, item.unit);
    }

    // Namespaces, views and unrelated fields are preserved, and the input is not mutated.
    assert.deepEqual(result.model.namespaces, reduced.namespaces);
    assert.deepEqual(result.model.views, reduced.views);
    assert.equal(JSON.stringify(reduced), snapshot);
  });
}

// The NOW fixture: a reduced {now:3} default with its independent ON UPDATE.
const nowFixtureSql =
  "CREATE TABLE t (b TIMESTAMP DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3))";

const nowSource = (over: Partial<DefinitionSource>): DefinitionSource => ({
  kind: "default-now",
  name: "b",
  table: { name: "t" },
  text: "CURRENT_TIMESTAMP(3)",
  unit: "COLUMN_DEFAULT",
  ...over,
});

test("default NOW: equal-fsp grammar synonyms and keyword case variants are accepted", () => {
  const reduced = canonicalOf(nowFixtureSql);
  for (const text of [
    "CURRENT_TIMESTAMP(3)",
    "NOW(3)",
    "now(3)",
    "Localtime(3)",
    "LOCALTIMESTAMP(3)",
    "current_timestamp(3)",
  ]) {
    const result = restoreAll(reduced, { defaults: [nowSource({ text })] });
    assert.deepEqual(result.refusals, [], text);
    assert.deepEqual(result.model.tables[0]!.columns[0]!.constraints, [
      { kind: "Default", properties: { now: 3 } },
      { kind: "OnUpdate", properties: { now: 3 } },
    ]);
  }
  // Bare forms match a modeled precision 0.
  const zero = canonicalOf("CREATE TABLE t (b TIMESTAMP DEFAULT CURRENT_TIMESTAMP)");
  for (const text of ["CURRENT_TIMESTAMP", "CURRENT_TIMESTAMP()", "NOW()"]) {
    const result = restoreAll(zero, { defaults: [nowSource({ text })] });
    assert.deepEqual(result.refusals, [], text);
    assert.deepEqual(result.model.tables[0]!.columns[0]!.constraints, [
      { kind: "Default", properties: { now: 0 } },
    ]);
  }
});

const nowRefusalCases: readonly {
  readonly defaults: readonly DefinitionSource[];
  readonly detail: string;
  readonly label: string;
  readonly unit?: string;
}[] = [
  { defaults: [], detail: "no definition was read", label: "missing row" },
  {
    defaults: [nowSource({}), nowSource({})],
    detail: "multiple definitions were read",
    label: "duplicate row",
    unit: "COLUMN_DEFAULT",
  },
  {
    defaults: [nowSource({ kind: "default-expression" })],
    detail: "expected default-now definition, found default-expression",
    label: "wrong kind",
    unit: "COLUMN_DEFAULT",
  },
  {
    defaults: [nowSource({ text: null })],
    detail: "no text was read",
    label: "null text",
    unit: "COLUMN_DEFAULT",
  },
  {
    defaults: [nowSource({ text: "1" })],
    detail: "default text is not a NOW default",
    label: "literal operand",
    unit: "COLUMN_DEFAULT",
  },
  {
    defaults: [nowSource({ text: "(1 + 1)" })],
    detail: "default text is not a NOW default",
    label: "expression operand",
    unit: "COLUMN_DEFAULT",
  },
  {
    defaults: [nowSource({ text: "NULL" })],
    detail: "default text is not a NOW default",
    label: "NOW NULL wrong form",
    unit: "COLUMN_DEFAULT",
  },
  {
    defaults: [nowSource({ text: "NOW" })],
    detail: nowParseDetail("NOW"),
    label: "missing required parentheses",
    unit: "COLUMN_DEFAULT",
  },
  {
    defaults: [nowSource({ text: "CURRENT_TIMESTAMP(7)" })],
    detail: nowParseDetail("CURRENT_TIMESTAMP(7)"),
    label: "precision above 6",
    unit: "COLUMN_DEFAULT",
  },
  {
    defaults: [nowSource({ text: "CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP" })],
    detail: nowParseDetail("CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP"),
    label: "trailing ON UPDATE",
    unit: "COLUMN_DEFAULT",
  },
  {
    defaults: [nowSource({ text: "DEFAULT CURRENT_TIMESTAMP" })],
    detail: nowParseDetail("DEFAULT CURRENT_TIMESTAMP"),
    label: "full DEFAULT wrapper",
    unit: "COLUMN_DEFAULT",
  },
  {
    defaults: [nowSource({ text: "CREATE TABLE t (b TIMESTAMP)" })],
    detail: nowParseDetail("CREATE TABLE t (b TIMESTAMP)"),
    label: "SHOW CREATE statement",
    unit: "COLUMN_DEFAULT",
  },
  {
    defaults: [nowSource({ text: "_utf8mb4'1'" })],
    detail: nowParseDetail("_utf8mb4'1'"),
    label: "unsupported introducer",
    unit: "COLUMN_DEFAULT",
  },
  {
    defaults: [nowSource({ text: "CURRENT_TIMESTAMP(2)" })],
    detail: "default precision 2 does not match modeled precision 3",
    label: "precision mismatch",
    unit: "COLUMN_DEFAULT",
  },
  {
    defaults: [nowSource({ text: "CURRENT_TIMESTAMP" })],
    detail: "default precision 0 does not match modeled precision 3",
    label: "bare keyword precision mismatch",
    unit: "COLUMN_DEFAULT",
  },
  {
    defaults: [nowSource({ name: "B" })],
    detail: "no definition was read",
    label: "case-variant column identity",
  },
];

for (const item of nowRefusalCases) {
  test(`default NOW refusal: ${item.label} omits the whole table`, () => {
    const reduced = canonicalOf(nowFixtureSql);
    const other = canonicalOf("CREATE TABLE u (c INT DEFAULT (1 + 1))");
    const model: DatabaseSchema = {
      namespaces: [],
      tables: [...reduced.tables, ...other.tables],
    };
    const snapshot = JSON.stringify(model);
    const result = restoreAll(model, {
      defaults: [
        ...item.defaults,
        { kind: "default-expression", name: "c", table: { name: "u" }, text: "1 + 1" },
      ],
    });
    // The broken table is omitted whole; the other table continues, restored.
    assert.deepEqual(
      result.model.tables.map((table) => table.name),
      ["u"],
      item.label,
    );
    assert.deepEqual(result.model.tables[0]!.columns[0]!.constraints, [
      { kind: "Default", properties: { expression: onePlusOne } },
    ]);
    assert.equal(result.refusals.length, 1, item.label);
    const refusal = result.refusals[0]!;
    assert.equal(refusal.category, "unsupported", item.label);
    assert.equal(refusal.kind, "column default", item.label);
    assert.equal(refusal.name, "t.b", item.label);
    assert.equal(refusal.detail, item.detail, item.label);
    if (item.unit === undefined) {
      assert.ok(!("unit" in refusal), item.label);
    } else {
      assert.equal(refusal.unit, item.unit, item.label);
    }
    assert.equal(JSON.stringify(model), snapshot, item.label);
  });
}

test("refusal order is CHECK then generated then default, with one whole-table omission", () => {
  const reduced = canonicalOf(`
CREATE DATABASE app;
CREATE TABLE app.bad (a INT DEFAULT (1 + 1), b INT AS (a * 2) STORED, CONSTRAINT bad_positive CHECK (a > 0));
CREATE TABLE app.good (a INT DEFAULT (1 + 1), b INT AS (a * 2) STORED, CONSTRAINT good_positive CHECK (a > 0));
`);
  // app.bad loses its check, generated and default sources simultaneously; app.good is valid.
  const result = restoreAll(reduced, {
    checks: [dmGoodCheck],
    defaults: [dmGoodDefault],
    generated: [dmGoodGenerated],
  });
  assert.deepEqual(
    result.refusals.map((item) => [item.kind, item.name, item.detail]),
    [
      ["check constraint", "app.bad.bad_positive", "no definition was read"],
      ["generated column expression", "app.bad.b", "no definition was read"],
      ["column default", "app.bad.a", "no definition was read"],
    ],
  );
  assert.deepEqual(
    result.model.tables.map((table) => table.identity),
    [{ name: "good", schema: "app" }],
  );
  // Multiple default failures follow column order.
  const twoDefaults = canonicalOf("CREATE TABLE t (a INT DEFAULT (1 + 1), b INT DEFAULT (2 + 2))");
  const multiple = restoreAll(twoDefaults, { defaults: [] });
  assert.deepEqual(
    multiple.refusals.map((item) => [item.kind, item.name, item.detail]),
    [
      ["column default", "t.a", "no definition was read"],
      ["column default", "t.b", "no definition was read"],
    ],
  );
  assert.deepEqual(multiple.model.tables, []);
});

test("unknown default records are ignored, even malformed", () => {
  const reduced = canonicalOf("CREATE TABLE t (a INT DEFAULT (1 + 1), e INT)");
  const result = restoreAll(reduced, {
    defaults: [
      { kind: "default-expression", name: "a", table: { name: "t" }, text: "1 + 1" },
      // Unknown column, unknown table, a column with no modeled Default, and a malformed record.
      { kind: "default-expression", name: "ghost", table: { name: "t" }, text: "1 +" },
      { kind: "default-expression", name: "a", table: { name: "ghost" }, text: "1 +" },
      { kind: "default-expression", name: "e", table: { name: "t" }, text: "1 +" },
      {
        kind: "default-expression",
        name: "a",
        table: null,
        text: null,
      } as unknown as DefinitionSource,
    ],
  });
  assert.deepEqual(result.refusals, []);
  assert.deepEqual(result.model.tables[0]!.columns[0]!.constraints, [
    { kind: "Default", properties: { expression: onePlusOne } },
  ]);
  // A present empty collection on a model with no Default targets is a successful no-op.
  const noDefaults = canonicalOf("CREATE TABLE t (a INT)");
  const noop = restoreAll(noDefaults, { defaults: [] });
  assert.deepEqual(noop.refusals, []);
  assert.deepEqual(noop.model, noDefaults);
});

test("literal defaults are recognized but always refused after common validation", () => {
  const reduced = canonicalOf("CREATE TABLE t (c INT DEFAULT 5)");
  assert.deepEqual(reduced.tables[0]!.columns[0]!.constraints, [
    { kind: "Default", properties: { literal: null } },
  ]);
  const literalSource = (over: Partial<DefinitionSource>): DefinitionSource => ({
    kind: "default-literal",
    name: "c",
    table: { name: "t" },
    text: "5",
    unit: "COLUMN_DEFAULT",
    ...over,
  });
  // A valid literal source reaches the slice boundary refusal with its unit copied.
  const refused = restoreAll(reduced, { defaults: [literalSource({})] });
  assert.deepEqual(refused.model.tables, []);
  assert.equal(refused.refusals.length, 1);
  assert.deepEqual(refused.refusals[0], {
    category: "unsupported",
    detail: "literal default restoration is outside this slice",
    kind: "column default",
    name: "t.c",
    unit: "COLUMN_DEFAULT",
  });
  // Common validation runs before the literal refusal.
  const missing = restoreAll(reduced, { defaults: [] });
  assert.equal(missing.refusals[0]!.detail, "no definition was read");
  assert.ok(!("unit" in missing.refusals[0]!));
  const duplicate = restoreAll(reduced, {
    defaults: [literalSource({ unit: "U1" }), literalSource({ unit: "U2" })],
  });
  assert.equal(duplicate.refusals[0]!.detail, "multiple definitions were read");
  assert.equal(duplicate.refusals[0]!.unit, "U1");
  const wrongKind = restoreAll(reduced, {
    defaults: [literalSource({ kind: "default-expression" })],
  });
  assert.equal(
    wrongKind.refusals[0]!.detail,
    "expected default-literal definition, found default-expression",
  );
  const nullText = restoreAll(reduced, { defaults: [literalSource({ text: null })] });
  assert.equal(nullText.refusals[0]!.detail, "no text was read");
  // A direct authored explicit DEFAULT NULL conservatively follows the literal refusal too.
  const authoredNull = modelOf("CREATE TABLE t (a INT DEFAULT NULL)");
  const authoredRefused = restoreAll(authoredNull, {
    defaults: [{ kind: "default-literal", name: "a", table: { name: "t" }, text: "NULL" }],
  });
  assert.equal(
    authoredRefused.refusals[0]!.detail,
    "literal default restoration is outside this slice",
  );
  assert.deepEqual(authoredRefused.model.tables, []);
});

test("canonical NULL distinctions: no-Default, text null, NOW NULL and string 'NULL'", () => {
  // Explicit DEFAULT NULL and an omitted default both canonicalize to no Default: no source is
  // needed even when the pass is activated.
  const explicitNull = canonicalOf("CREATE TABLE t (a INT DEFAULT NULL)");
  assert.deepEqual(explicitNull.tables[0]!.columns[0]!.constraints, []);
  const omitted = canonicalOf("CREATE TABLE t (a INT)");
  for (const model of [explicitNull, omitted]) {
    const result = restoreAll(model, { defaults: [] });
    assert.deepEqual(result.refusals, []);
    assert.deepEqual(result.model, model);
  }
  // A string 'NULL' default canonicalizes to {literal:null} and follows the literal refusal,
  // distinct from the no-Default cases above.
  const stringNull = canonicalOf("CREATE TABLE t (a VARCHAR(3) DEFAULT 'NULL')");
  assert.deepEqual(stringNull.tables[0]!.columns[0]!.constraints, [
    { kind: "Default", properties: { literal: null } },
  ]);
  const stringRefused = restoreAll(stringNull, {
    defaults: [{ kind: "default-literal", name: "a", table: { name: "t" }, text: "'NULL'" }],
  });
  assert.equal(
    stringRefused.refusals[0]!.detail,
    "literal default restoration is outside this slice",
  );
  // text null on a modeled expression default is a refusal, never a NullLiteral or a removal.
  const expressionModel = canonicalOf("CREATE TABLE t (a INT DEFAULT (1 + 1))");
  const snapshot = JSON.stringify(expressionModel);
  const nullText = restoreAll(expressionModel, {
    defaults: [{ kind: "default-expression", name: "a", table: { name: "t" }, text: null }],
  });
  assert.equal(nullText.refusals[0]!.detail, "no text was read");
  assert.deepEqual(nullText.model.tables, []);
  assert.equal(JSON.stringify(expressionModel), snapshot);
  // The unquoted string "NULL" is expression text, not SQL NULL: it parses to NullLiteral and
  // takes the AST-based refusal, not the null-text one.
  const stringText = restoreAll(expressionModel, {
    defaults: [{ kind: "default-expression", name: "a", table: { name: "t" }, text: "NULL" }],
  });
  assert.equal(
    stringText.refusals[0]!.detail,
    "null default expression restoration is outside this slice pending raw MySQL evidence",
  );
});

test("expression NULL is refused AST-based across case and parenthesized variants", () => {
  const reduced = canonicalOf("CREATE TABLE t (a INT DEFAULT (1 + 1))");
  for (const text of ["NULL", "null", "Null", "(NULL)", "( null )", "((NULL))"]) {
    const result = restoreAll(reduced, {
      defaults: [{ kind: "default-expression", name: "a", table: { name: "t" }, text, unit: "U" }],
    });
    assert.deepEqual(result.model.tables, [], text);
    assert.equal(result.refusals.length, 1, text);
    assert.deepEqual(result.refusals[0], {
      category: "unsupported",
      detail:
        "null default expression restoration is outside this slice pending raw MySQL evidence",
      kind: "column default",
      name: "t.a",
      unit: "U",
    });
  }
  // A quoted string 'NULL' is a StringLiteral, not SQL NULL: it restores as an expression.
  const quoted = restoreAll(reduced, {
    defaults: [{ kind: "default-expression", name: "a", table: { name: "t" }, text: "'NULL'" }],
  });
  assert.deepEqual(quoted.refusals, []);
  assert.deepEqual(quoted.model.tables[0]!.columns[0]!.constraints, [
    { kind: "Default", properties: { expression: { _tag: "StringLiteral", value: "NULL" } } },
  ]);
  const sql = Effect.runSync(
    schemaDocument.encode(Effect.runSync(fromDatabaseSchema(quoted.model))),
  );
  assert.ok(sql.includes("DEFAULT ('NULL')"), sql);
});

test("modeled default form uses own-key presence of exactly one key", () => {
  const source: DefinitionSource = {
    kind: "default-expression",
    name: "a",
    table: { name: "t" },
    text: "1 + 1",
    unit: "U",
  };
  const modelWith = (properties: Record<string, SchemaValue>): DatabaseSchema =>
    handModel([handTable({ name: "t" }, "t", [handColumn("a", [handDefault(properties)])])]);
  const malformed = "modeled default must have exactly one of expression, now or literal";
  // No key, multiple keys and unknown-only keys are malformed; priority never guesses.
  for (const properties of [{}, { expression: null, now: 3 }, { sentinel: 1 }]) {
    const model = modelWith(properties);
    const snapshot = JSON.stringify(model);
    const result = restoreAll(model, { defaults: [source] });
    assert.deepEqual(result.model.tables, [], JSON.stringify(properties));
    assert.equal(result.refusals.length, 1);
    assert.equal(result.refusals[0]!.detail, malformed);
    assert.equal(result.refusals[0]!.unit, "U");
    assert.equal(JSON.stringify(model), snapshot);
  }
  // A reduced null value is still recognizable by its own key.
  const reducedNull = restoreAll(modelWith({ expression: null }), { defaults: [source] });
  assert.deepEqual(reducedNull.refusals, []);
  assert.deepEqual(reducedNull.model.tables[0]!.columns[0]!.constraints, [
    { kind: "Default", properties: { expression: onePlusOne } },
  ]);
  // Unrelated sentinels survive; only the modeled expression is replaced, and inputs are
  // immutable. (Kept separate from writer-valid composition: the writer refuses unknown keys.)
  const sentinelModel = modelWith({ expression: null, other: 42, sentinel: "keep" });
  const sentinelSnapshot = JSON.stringify(sentinelModel);
  const sentinelSourceSnapshot = JSON.stringify(source);
  const sentinel = restoreAll(sentinelModel, { defaults: [source] });
  assert.deepEqual(sentinel.refusals, []);
  assert.deepEqual(sentinel.model.tables[0]!.columns[0]!.constraints, [
    {
      kind: "Default",
      properties: { expression: onePlusOne, other: 42, sentinel: "keep" },
    },
  ]);
  assert.equal(JSON.stringify(sentinelModel), sentinelSnapshot);
  assert.equal(JSON.stringify(source), sentinelSourceSnapshot);
  // A modeled now form with a sentinel merges only now.
  const nowSentinel = restoreAll(modelWith({ now: 3, sentinel: "keep" }), {
    defaults: [{ ...source, kind: "default-now", text: "CURRENT_TIMESTAMP(3)" }],
  });
  assert.deepEqual(nowSentinel.refusals, []);
  assert.deepEqual(nowSentinel.model.tables[0]!.columns[0]!.constraints, [
    { kind: "Default", properties: { now: 3, sentinel: "keep" } },
  ]);
});

test("activation is exactly defaults !== undefined", () => {
  const target = canonicalOf(
    "CREATE TABLE t (a INT DEFAULT (1 + 1), b TIMESTAMP DEFAULT CURRENT_TIMESTAMP(3))",
  );
  const missing = (result: { refusals: readonly { detail: string; name: string }[] }) =>
    result.refusals.map((item) => [item.name, item.detail]);
  // Absent and explicitly undefined skip the pass: no default refusals, model untouched.
  const absent = restoreAll(target, {});
  assert.deepEqual(absent.refusals, []);
  assert.deepEqual(absent.model, target);
  assert.deepEqual(restoreAll(target, { defaults: undefined }), absent);
  // Every other supplied value activates an empty index: missing refusals, whole-table omission.
  for (const supplied of [null, [], {}, "x", 0]) {
    const result = restoreAll(target, { defaults: supplied as never });
    assert.deepEqual(missing(result), [
      ["t.a", "no definition was read"],
      ["t.b", "no definition was read"],
    ]);
    assert.deepEqual(result.model.tables, []);
  }
  // On a model with no Default targets the same values are a successful no-op.
  const noTarget = canonicalOf("CREATE TABLE t (a INT)");
  for (const supplied of [null, [], {}, "x", 0]) {
    const result = restoreAll(noTarget, { defaults: supplied as never });
    assert.deepEqual(result.refusals, []);
    assert.deepEqual(result.model, noTarget);
  }
});

// PD-28 turn-9/turn-10 review: combined-failure cases pin the validation precedence
// missing -> duplicate -> malformed modeled form -> wrong kind -> null text -> form-specific
// parsing (the NullLiteral refusal is form-specific, after the complete parse). Missing and
// duplicate are mutually exclusive (zero vs several matches), so that pair has no combined
// case; every other co-occurring adjacent pair is pinned by a case in this matrix, by the two
// turn-10 tests at the end of the file (missing and duplicate ahead of the malformed-form
// check), or by an existing isolated case (null text ahead of expression/NOW parsing and of
// the literal refusal) — each with mutation evidence in the review report. Every case asserts
// the EARLIEST applicable detail, the unit rule, whole-table omission and input immutability.
test("default validation precedence: combined failures refuse with the earliest applicable detail", () => {
  const expressionModel = canonicalOf("CREATE TABLE t (a INT DEFAULT (1 + 1))");
  const nowModel = canonicalOf("CREATE TABLE t (a TIMESTAMP DEFAULT CURRENT_TIMESTAMP(3))");
  const literalModel = canonicalOf("CREATE TABLE t (a INT DEFAULT 5)");
  const malformedModel = (properties: Record<string, SchemaValue>): DatabaseSchema =>
    handModel([handTable({ name: "t" }, "t", [handColumn("a", [handDefault(properties)])])]);
  const src = (over: Partial<DefinitionSource>): DefinitionSource => ({
    kind: "default-expression",
    name: "a",
    table: { name: "t" },
    text: "1 + 1",
    unit: "U",
    ...over,
  });
  const malformed = "modeled default must have exactly one of expression, now or literal";
  const expectRefusal = (
    model: DatabaseSchema,
    defaults: readonly DefinitionSource[],
    detail: string,
    unit: string | undefined,
    name: string,
    label: string,
  ): void => {
    const snapshot = JSON.stringify(model);
    const result = restoreAll(model, { defaults });
    assert.deepEqual(result.model.tables, [], label);
    assert.equal(result.refusals.length, 1, label);
    const refusal = result.refusals[0]!;
    assert.equal(refusal.category, "unsupported", label);
    assert.equal(refusal.kind, "column default", label);
    assert.equal(refusal.name, name, label);
    assert.equal(refusal.detail, detail, label);
    if (unit === undefined) {
      assert.ok(!("unit" in refusal), label);
    } else {
      assert.equal(refusal.unit, unit, label);
    }
    assert.equal(JSON.stringify(model), snapshot, label);
  };
  // Duplicate precedes wrong kind, null text and expression NULL; the first matching unit is
  // copied and the later sources are never examined.
  expectRefusal(
    expressionModel,
    [
      src({ kind: "default-now", text: null, unit: "U1" }),
      src({ kind: "default-literal", text: "NULL", unit: "U2" }),
    ],
    "multiple definitions were read",
    "U1",
    "t.a",
    "duplicate + wrong kind + null text + expression NULL",
  );
  expectRefusal(
    expressionModel,
    [src({ text: null, unit: "U1" }), src({ unit: "U2" })],
    "multiple definitions were read",
    "U1",
    "t.a",
    "duplicate + null text on the first source",
  );
  expectRefusal(
    expressionModel,
    [src({ text: "NULL", unit: "U1" }), src({ unit: "U2" })],
    "multiple definitions were read",
    "U1",
    "t.a",
    "duplicate + expression NULL on the first source",
  );
  // A malformed modeled form precedes wrong kind, null text and expression NULL.
  expectRefusal(
    malformedModel({}),
    [src({ kind: "default-now", text: null })],
    malformed,
    "U",
    "t.a",
    "malformed form (no key) + wrong kind + null text",
  );
  expectRefusal(
    malformedModel({ expression: null, now: 3 }),
    [src({ text: null })],
    malformed,
    "U",
    "t.a",
    "malformed form (multiple keys) + null text",
  );
  expectRefusal(
    malformedModel({}),
    [src({ text: "NULL" })],
    malformed,
    "U",
    "t.a",
    "malformed form + expression NULL",
  );
  // Wrong kind precedes null text and expression NULL, on both expression- and NOW-modeled
  // columns.
  expectRefusal(
    expressionModel,
    [src({ kind: "default-now", text: null })],
    "expected default-expression definition, found default-now",
    "U",
    "t.a",
    "wrong kind + null text",
  );
  expectRefusal(
    expressionModel,
    [src({ kind: "default-now", text: "NULL" })],
    "expected default-expression definition, found default-now",
    "U",
    "t.a",
    "wrong kind + expression NULL",
  );
  expectRefusal(
    nowModel,
    [src({ kind: "default-expression", text: null })],
    "expected default-now definition, found default-expression",
    "U",
    "t.a",
    "NOW-modeled wrong kind + null text",
  );
  // Null text precedes the form-specific literal refusal.
  expectRefusal(
    literalModel,
    [src({ kind: "default-literal", text: null })],
    "no text was read",
    "U",
    "t.a",
    "null text + literal form",
  );
  // Several columns fail simultaneously: refusals follow column order, each with its own
  // earliest applicable detail, and the whole table is omitted once.
  const twoColumns = canonicalOf(
    "CREATE TABLE t (a INT DEFAULT (1 + 1), b TIMESTAMP DEFAULT CURRENT_TIMESTAMP(3))",
  );
  const snapshot = JSON.stringify(twoColumns);
  const combined = restoreAll(twoColumns, {
    defaults: [
      src({ kind: "default-now", text: null, unit: "U1" }),
      src({ unit: "U2" }),
      src({ kind: "default-expression", name: "b", text: null, unit: "U3" }),
    ],
  });
  assert.deepEqual(combined.model.tables, []);
  assert.deepEqual(
    combined.refusals.map((item) => [item.name, item.detail, item.unit]),
    [
      ["t.a", "multiple definitions were read", "U1"],
      ["t.b", "expected default-now definition, found default-expression", "U3"],
    ],
  );
  assert.equal(JSON.stringify(twoColumns), snapshot);
});

// PD-28 turn-9 review: form detection is OWN-KEY presence, so inherited form keys must not
// count. Ordinary object literals cannot distinguish Object.hasOwn from the `in` operator;
// these prototype-bearing fixtures can.
test("modeled default form keys are own keys only, never inherited", () => {
  const source: DefinitionSource = {
    kind: "default-expression",
    name: "a",
    table: { name: "t" },
    text: "1 + 1",
    unit: "U",
  };
  const malformed = "modeled default must have exactly one of expression, now or literal";
  // An inherited-only form key is not a modeled form: malformed, whole table omitted.
  const inheritedOnly = Object.create({ expression: null }) as Record<string, SchemaValue>;
  inheritedOnly.sentinel = "keep";
  const modelA = handModel([
    handTable({ name: "t" }, "t", [handColumn("a", [handDefault(inheritedOnly)])]),
  ]);
  const snapshotA = JSON.stringify(modelA);
  const refused = restoreAll(modelA, { defaults: [source] });
  assert.deepEqual(refused.model.tables, []);
  assert.equal(refused.refusals.length, 1);
  assert.equal(refused.refusals[0]!.category, "unsupported");
  assert.equal(refused.refusals[0]!.kind, "column default");
  assert.equal(refused.refusals[0]!.name, "t.a");
  assert.equal(refused.refusals[0]!.detail, malformed);
  assert.equal(refused.refusals[0]!.unit, "U");
  assert.equal(JSON.stringify(modelA), snapshotA);
  // One own form key plus DIFFERENT inherited form keys stays valid: the own key wins, the
  // inherited keys are ignored, and unrelated own fields are preserved without the inherited
  // keys becoming own keys of the restored properties.
  const mixed = Object.create({ literal: null, now: 3 }) as Record<string, SchemaValue>;
  mixed.expression = null;
  mixed.sentinel = "keep";
  const modelB = handModel([
    handTable({ name: "t" }, "t", [handColumn("a", [handDefault(mixed)])]),
  ]);
  const snapshotB = JSON.stringify(modelB);
  const restored = restoreAll(modelB, { defaults: [source] });
  assert.deepEqual(restored.refusals, []);
  assert.deepEqual(restored.model.tables[0]!.columns[0]!.constraints, [
    { kind: "Default", properties: { expression: onePlusOne, sentinel: "keep" } },
  ]);
  const properties = restored.model.tables[0]!.columns[0]!.constraints[0]!.properties;
  assert.deepEqual(Object.keys(properties).sort(), ["expression", "sentinel"]);
  assert.equal(JSON.stringify(modelB), snapshotB);
});

// PD-28 turn-9 review: the combined composition must cover BOTH generated storage keywords.
// VIRTUAL and STORED columns restore side by side with exact ASTs, both storage keywords are
// emitted, and schemaParts plus canonical replay round-trip the fully restored model.
test("combined CHECK/generated/default: VIRTUAL and STORED storage both survive restoration", () => {
  const aPlusOne = {
    _tag: "BinaryExpression",
    left: { _tag: "ColumnReference", column: "a" },
    operator: "+",
    right: { _tag: "NumericLiteral", value: "1" },
  };
  const authored = modelOf(`
CREATE DATABASE app;
CREATE TABLE app.t (
  a INT DEFAULT (1 + 1),
  b INT AS (a * 2) VIRTUAL,
  c INT AS (a + 1) STORED,
  CONSTRAINT t_positive CHECK (a > 0)
);
`);
  const reduced = Effect.runSync(canonicalDatabaseSchema(authored, defaults));
  const definitions: ExtractDefinitions = {
    checks: [
      { kind: "check", name: "t_positive", table: { name: "t", schema: "app" }, text: "a > 0" },
    ],
    defaults: [
      {
        kind: "default-expression",
        name: "a",
        table: { name: "t", schema: "app" },
        text: "1 + 1",
      },
    ],
    generated: [
      { kind: "generated", name: "b", table: { name: "t", schema: "app" }, text: "a * 2" },
      { kind: "generated", name: "c", table: { name: "t", schema: "app" }, text: "a + 1" },
    ],
  };
  const modelSnapshot = JSON.stringify(reduced);
  const definitionsSnapshot = JSON.stringify(definitions);
  const restored = restoreAll(reduced, definitions);
  assert.deepEqual(restored.refusals, []);
  assert.notDeepEqual(restored.model, reduced);
  const table = restored.model.tables[0]!;
  // Exact ASTs and exact storage for both generated columns, plus the restored default/check.
  assert.deepEqual(table.columns[0]!.constraints, [
    { kind: "Default", properties: { expression: onePlusOne } },
  ]);
  assert.deepEqual(table.columns[1]!.constraints, [
    { kind: "Generated", properties: { expression: aTimesTwo, storage: "VIRTUAL" } },
  ]);
  assert.deepEqual(table.columns[2]!.constraints, [
    { kind: "Generated", properties: { expression: aPlusOne, storage: "STORED" } },
  ]);
  assert.deepEqual(table.constraints, [
    { kind: "Check", properties: { expression: aGtZero, name: "t_positive" } },
  ]);
  // Both storage keywords are emitted, with the expression default and check intact.
  const statements = Effect.runSync(fromDatabaseSchema(restored.model));
  const sql = Effect.runSync(schemaDocument.encode(statements));
  assert.ok(sql.includes("GENERATED ALWAYS AS (a * 2) VIRTUAL"), sql);
  assert.ok(sql.includes("GENERATED ALWAYS AS (a + 1) STORED"), sql);
  assert.ok(sql.includes("DEFAULT (1 + 1)"), sql);
  assert.ok(sql.includes("CONSTRAINT t_positive CHECK (a > 0)"), sql);
  // schemaParts succeeds on the fully restored model; canonical replay equals the reduced
  // model and formatting is a fixed point; restoration is idempotent; inputs are immutable.
  const written = partsOf(restored.model, "conn");
  assert.deepEqual(
    written.map((item) => item.path),
    [
      ["0-databases", "app", "database"],
      ["2-tables", "app", "t"],
    ],
  );
  const replayed = modelOf(written.map((item) => item.sql).join("\n"));
  assert.deepEqual(Effect.runSync(canonicalDatabaseSchema(replayed, defaults)), reduced);
  assert.deepEqual(partsOf(replayed, "conn"), written);
  assert.deepEqual(restoreAll(restored.model, definitions), restored);
  assert.equal(JSON.stringify(reduced), modelSnapshot);
  assert.equal(JSON.stringify(definitions), definitionsSnapshot);
});

// PD-28 turn-10 review: the malformed-modeled-form check must also come AFTER missing and
// duplicate. These two tests combine a malformed form with an empty and with a duplicate
// source set, so hoisting the form check above either position changes a result.
test("default precedence: malformed modeled form with no matching source refuses as missing", () => {
  const model = handModel([handTable({ name: "t" }, "t", [handColumn("a", [handDefault({})])])]);
  const snapshot = JSON.stringify(model);
  const result = restoreAll(model, { defaults: [] });
  assert.deepEqual(result.model.tables, []);
  assert.equal(result.refusals.length, 1);
  const refusal = result.refusals[0]!;
  assert.equal(refusal.category, "unsupported");
  assert.equal(refusal.kind, "column default");
  assert.equal(refusal.name, "t.a");
  assert.equal(refusal.detail, "no definition was read");
  assert.ok(!("unit" in refusal));
  assert.equal(JSON.stringify(model), snapshot);
});

test("default precedence: malformed modeled form with duplicate sources refuses as duplicate", () => {
  const model = handModel([
    handTable({ name: "t" }, "t", [handColumn("a", [handDefault({ expression: null, now: 3 })])]),
  ]);
  const snapshot = JSON.stringify(model);
  const source = (unit: string): DefinitionSource => ({
    kind: "default-expression",
    name: "a",
    table: { name: "t" },
    text: "1 + 1",
    unit,
  });
  const result = restoreAll(model, { defaults: [source("U1"), source("U2")] });
  assert.deepEqual(result.model.tables, []);
  assert.equal(result.refusals.length, 1);
  const refusal = result.refusals[0]!;
  assert.equal(refusal.category, "unsupported");
  assert.equal(refusal.kind, "column default");
  assert.equal(refusal.name, "t.a");
  assert.equal(refusal.detail, "multiple definitions were read");
  assert.equal(refusal.unit, "U1");
  assert.equal(JSON.stringify(model), snapshot);
});
