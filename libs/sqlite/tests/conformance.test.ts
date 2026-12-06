// Conformance checks of ADR 0002 (Decision 5) for the SQLite grammar and the
// test-only mini-dialect: round-trip symmetry for every rule, JSON restoration,
// recursion through the derived expression, and coexistence in one process.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import {
  assertIndependent,
  captureIsolation,
  coverage,
  grammarConformance,
  modelConformance,
  replayConformance,
  rulesOf,
} from "@uncutsql/conformance";
import type { Enumeration } from "@uncutsql/conformance";
import type { SemanticSubject } from "@uncutsql/core";
import { differences, equivalences, schemas } from "@uncutsql/sqlite/conformance";

import { columnConstraint } from "../src/codecs/column-constraint.ts";
import { binaryPrecedence, unaryPrecedence } from "../src/codecs/expression/operators.ts";
import { subqueryRules } from "../src/codecs/expression/sqlite-members.ts";
import { orderingTerm } from "../src/codecs/ordering-term.ts";
import { queryRules } from "../src/codecs/query/query.ts";
import { sqliteTableOptions, tableOptionsRule } from "../src/codecs/table-options.ts";
import { columnTypes } from "../src/codecs/type-name.ts";
import {
  columnType,
  createIndex,
  createTable,
  dialect,
  expression,
  fromDatabaseSchema,
  grammar,
  languageService,
  schema,
  sqlExpression,
  sqliteGrammar,
  sqlQuery,
  tableReference,
} from "../src/index.ts";
import { contextualNameKeywords, keywords } from "../src/lexer/keywords.ts";
import { trivia } from "../src/tokens.ts";
import {
  arraySchema,
  arrayStatements,
  arrayTable,
  arrayTableAs,
  bareArrayFixtures,
  extend,
  shared,
  sqliteCorpus,
} from "./conformance/rules.ts";

// ---------------------------------------------------------------------------
// Snapshots taken before any derived grammar exists in this process.

/** Decodes and re-encodes a source, or describes the rejection. */
const format = <A, E>(
  codec: {
    readonly decode: (source: string) => Effect.Effect<A, E>;
    readonly encode: (value: A) => Effect.Effect<string, unknown>;
  },
  source: string,
): string => {
  const result = Effect.runSync(Effect.result(codec.decode(source)));
  return Result.isSuccess(result)
    ? Effect.runSync(codec.encode(result.success))
    : `rejected: ${String(result.failure)}`;
};

const fixtures = new URL("./fixtures/", import.meta.url);
const demo = new URL("../../../apps/demo/examples/", import.meta.url);

/** How each SQLite fixture group is read, with the published codecs of the default grammar. */
const corpusFormatters: Readonly<Record<string, (source: string) => string>> = {
  "create-table/valid": (source) => format(createTable, source),
  demo: (source) => format(schema, source),
  "previous/column-constraint/valid": (source) =>
    format(document(columnConstraint, trivia), source),
  "previous/filter-clause/valid": (source) => format(sqlExpression, `count(*) ${source}`),
  "previous/frame-spec/valid": (source) => format(sqlExpression, `sum(value) OVER (${source})`),
  "previous/indexed-column/valid": (source) =>
    format(createIndex, `CREATE INDEX i ON t(${source})`),
  "previous/join-clause/valid": (source) => format(sqlQuery, `SELECT * FROM ${source}`),
  "previous/join-constraint/valid": (source) =>
    format(sqlQuery, `SELECT * FROM a JOIN b ${source}`),
  "previous/join-operator/valid": (source) => format(sqlQuery, `SELECT * FROM a ${source} b`),
  "previous/ordering-term/valid": (source) =>
    format(document(orderingTerm(expression), trivia), source),
  "previous/over-clause/valid": (source) => format(sqlExpression, `sum(value) ${source}`),
  "previous/raise-function/valid": (source) => format(sqlExpression, source),
  "previous/select-core/valid": (source) => format(sqlQuery, source),
  "previous/select-statement/valid": (source) => format(sqlQuery, source),
  "previous/select-values/valid.sql": (source) => format(sqlQuery, source),
  "previous/table-options/valid": (source) =>
    format(document(tableOptionsRule(sqliteTableOptions), trivia), source),
  "previous/table-or-subquery/valid": (source) => format(sqlQuery, `SELECT * FROM ${source}`),
  "previous/table-reference/valid": (source) => format(document(tableReference, trivia), source),
  "previous/type-name/valid": (source) => format(document(columnType, trivia), source),
  "schema/valid": (source) => format(schema, source),
};

/** The SQLite output of every valid fixture and demo schema, by file. */
const formatCorpus = (): ReadonlyMap<string, string> => {
  const outputs = new Map<string, string>();
  const groups = globSync("**/valid{,.sql}", { cwd: fixtures }).toSorted();
  assert.deepEqual(
    groups,
    Object.keys(corpusFormatters)
      .filter((group) => group !== "demo")
      .toSorted(),
    "every valid fixture group has a formatter",
  );
  for (const group of groups) {
    const formatter = corpusFormatters[group];
    assert.ok(formatter, group);
    const files = group.endsWith(".sql")
      ? [group]
      : globSync("*.sql", { cwd: new URL(`${group}/`, fixtures) }).map(
          (file) => `${group}/${file}`,
        );
    for (const file of files.toSorted()) {
      outputs.set(file, formatter(readFileSync(new URL(file, fixtures), "utf8")));
    }
  }
  const demoFormatter = corpusFormatters.demo;
  assert.ok(demoFormatter);
  for (const file of globSync("**/*.sql", { cwd: demo }).toSorted()) {
    outputs.set(`demo/${file}`, demoFormatter(readFileSync(new URL(file, demo), "utf8")));
  }
  return outputs;
};

/** The exported module-level word lists and objects that grammars read. */
const sharedState = () => ({
  binaryPrecedence: Object.entries(binaryPrecedence),
  columnTypes: [...columnTypes],
  contextualNameKeywords: [...contextualNameKeywords],
  keywords: [...keywords],
  queryRules: Object.entries(queryRules),
  subqueryRules: Object.entries(subqueryRules),
  unaryPrecedence: Object.entries(unaryPrecedence),
});

const isolation = captureIsolation({ corpus: formatCorpus, sharedState });

// The fixture builds the mini-dialect when it is loaded: load it only now.
const { arrayExpression, commentConstraint, makeMini, mini, miniExpressions } =
  await import("./fixtures/mini-dialect.ts");

// ---------------------------------------------------------------------------
// Helpers.

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const accepts = <A, E>(effect: Effect.Effect<A, E>): boolean =>
  Result.isSuccess(Effect.runSync(Effect.result(effect)));

/**
 * The lexicon is data; the lexical record is enumerated recursively
 * (`lexical.names.identifier`, …), skipping its factories.
 */
const enumeration: Enumeration = { data: ["lexicon", "tableOptions"], nested: ["lexical"] };

// ---------------------------------------------------------------------------
// Fixture corpora: SQLite's in `./conformance/rules.ts`, mini's below.

const miniCorpus = extend(extend(shared, bareArrayFixtures(false)), {
  columnConstraint: {
    accepted: [`CONSTRAINT "c" COMMENT 'it''s'`, "DEFAULT (ARRAY[1, ARRAY[2]])"],
    rejected: [`COLLATE "nocase"`, "DEFAULT ARRAY[1]", "DEFAULT (ARRAY[a])"],
  },
  "columnConstraints.Check": { accepted: ["CHECK (a IN (SELECT ARRAY[1, 2]))"] },
  "columnConstraints.Comment": {
    accepted: ["COMMENT 'a comment'"],
    rejected: ["COMMENT", "COMMENT a"],
  },
  "columnConstraints.Default": {
    accepted: ["DEFAULT (ARRAY[1, 'a', NULL])"],
    rejected: ["DEFAULT ARRAY[1]", "DEFAULT (ARRAY[a])"],
  },
  "columnConstraints.Generated": { accepted: ["AS (ARRAY[a, b + 1]) VIRTUAL"] },
  columnDefinition: {
    accepted: [`"a" TEXT NOT NULL COMMENT 'x'`],
    rejected: [`"a" TEXT COLLATE "nocase"`],
  },
  createTable: { accepted: [`${arrayTable};`], rejected: [`${arrayTableAs};`] },
  createTableStatement: {
    accepted: [`${arrayTable};`, `${arrayTableAs};`],
    rejected: [`CREATE TABLE "t" AS SELECT 1 WHERE ARRAY[];`],
  },
  createTableStatementBodyGrammar: {
    accepted: [arrayTableAs],
    rejected: [`CREATE TABLE "t" AS SELECT ARRAY[1,]`],
  },
  createTableStatementGrammar: {
    accepted: [`${arrayTableAs};`],
    rejected: [`CREATE TABLE "t" AS SELECT ARRAY 1;`],
  },
  expression: {
    accepted: ["ARRAY[1, ARRAY[a, 2 + 3]] || 'x'", "-ARRAY[1] COLLATE nocase", "ARRAY[(SELECT 1)]"],
    rejected: ["ARRAY[]", "ARRAY[1,]", "ARRAY 1"],
  },
  query: { accepted: ["SELECT ARRAY[a] AS b FROM t WHERE ARRAY[1] IN (SELECT ARRAY[1])"] },
  schema: {
    accepted: [`${arrayTable};`, arraySchema],
    rejected: [`CREATE INDEX "i" ON "t" (ARRAY[]);`],
  },
  schemaGrammar: {
    accepted: arrayStatements,
    rejected: [`CREATE VIEW "v" AS SELECT ARRAY[1,]`],
  },
  tableConstraint: { accepted: ["CHECK (ARRAY[a] <> ARRAY[b])"] },
  "tableConstraints.Check": { accepted: ["CHECK (ARRAY[a] IN (SELECT ARRAY[1]))"] },
});

// ---------------------------------------------------------------------------
// (1) and (2): round-trip symmetry and JSON restoration for every rule.

grammarConformance("SQLite", grammar, sqliteCorpus, enumeration);
grammarConformance("mini", mini, miniCorpus, enumeration);

// ---------------------------------------------------------------------------
// Model chain: every schema of the corpus survives JSON restoration through
// decodeDatabaseSchema with an empty diff and no procedures.

modelConformance("SQLite", { dialect, fromDatabaseSchema, schemas });

const schemaDocuments = [
  ...schemas,
  ...[...equivalences, ...differences].flatMap(({ a, b, name }) => [
    { file: `${name}.a.sql`, text: a },
    { file: `${name}.b.sql`, text: b },
  ]),
];

test("SQLite: language service AST matches dialect parsing", () => {
  for (const { file, text } of schemaDocuments) {
    const parsed = Effect.runSync(Effect.result(dialect.parse(text)));
    const analysis = languageService.analyze(text);
    if (Result.isSuccess(parsed)) {
      assert.deepStrictEqual(analysis.ast, parsed.success, file);
    } else {
      assert.ok(!Object.hasOwn(analysis, "ast"), file);
    }
  }

  const invalid = "CREATE TABLE t (";
  assert.ok(Result.isFailure(Effect.runSync(Effect.result(dialect.parse(invalid)))));
  assert.ok(!Object.hasOwn(languageService.analyze(invalid), "ast"));

  const outOfOrder = "DROP TABLE t; CREATE TABLE t (a);";
  const analysis = languageService.analyze(outOfOrder);
  assert.ok(analysis.diagnostics.length > 0);
  assert.deepStrictEqual(analysis.ast, Effect.runSync(dialect.parse(outOfOrder)));
});

test("SQLite: declaration subjects cover the converted schema", () => {
  for (const { file, text } of schemaDocuments) {
    const parsed = Effect.runSync(Effect.result(schema.decodeWithSourceMap(text)));
    if (Result.isFailure(parsed)) {
      continue;
    }
    const { sourceMap, value: statements } = parsed.success;
    const { declarations } = languageService.analyze(text);
    const ctas = statements.flatMap((statement, index) =>
      statement._tag === "CreateTableAs" ? [sourceMap[index]!] : [],
    );
    for (const { kind, selection, subject } of declarations) {
      if (
        kind === undefined ||
        ctas.some(({ end, start }) => start <= selection.start && selection.end <= end)
      ) {
        assert.equal(subject, undefined, file);
      }
    }
    const converted = Effect.runSync(Effect.result(dialect.toDatabaseSchema(statements, "after")));
    if (Result.isSuccess(converted)) {
      const expected = converted.success.tables.flatMap(
        ({ columns, identity }): SemanticSubject[] => [
          { table: identity },
          ...columns.map(({ key }) => ({ column: { key, table: identity } })),
        ],
      );
      const actual = declarations.flatMap(({ subject }) =>
        subject === undefined ? [] : [subject],
      );
      for (const subject of actual) {
        assert.ok(
          expected.some((identity) => isDeepStrictEqual(identity, subject)),
          `${file}: unexpected ${JSON.stringify(subject)}`,
        );
      }
      for (const identity of expected) {
        assert.ok(
          actual.some((subject) => isDeepStrictEqual(subject, identity)),
          `${file}: missing ${JSON.stringify(identity)}`,
        );
      }
    }
  }
});

/** Fixtures the static replay cannot read yet, with the slice of ADR 0036 expected to fix each. */
const notReplayableYet: Readonly<Record<string, string>> = {};

replayConformance(
  "SQLite",
  { dialect, differences, equivalences, fromDatabaseSchema, schemas },
  notReplayableYet,
);

test("the schema corpus has the valid schema fixtures and the demo's evolution examples", () => {
  const files = schemas.map((fixture) => fixture.file);
  const valid = files.filter((file) => file.startsWith("tests/fixtures/schema/valid/"));
  assert.ok(valid.length >= 5, "at least five valid schema fixtures");
  assert.deepEqual(
    files.filter((file) => file.startsWith("apps/demo/examples/")),
    globSync("*.sql", { cwd: new URL("evolution/", demo) })
      .toSorted()
      .map((file) => `apps/demo/examples/evolution/${file}`),
  );
  // Tables, indexes, views and triggers all appear in the valid fixtures.
  const models = schemas
    .filter((fixture) => valid.includes(fixture.file))
    .map((fixture) =>
      Effect.runSync(Effect.flatMap(dialect.parse(fixture.text), dialect.toDatabaseSchema)),
    );
  assert.ok(models.some((model) => model.tables.length > 0));
  assert.ok(models.some((model) => model.tables.some((table) => (table.indexes ?? []).length > 0)));
  assert.ok(models.some((model) => (model.views ?? []).length > 0));
  assert.ok(models.some((model) => (model.triggers ?? []).length > 0));
});

test("the ./conformance export is development-only", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(manifest.exports["./conformance"], "./tests/conformance/corpus.ts");
  assert.equal(manifest.publishConfig.exports["./conformance"], undefined);
  assert.deepEqual(manifest.files, ["dist"]);
});

test("the harness reports rules without a fixture and fixtures without a rule", () => {
  // The SQLite corpus lacks the added COMMENT form and describes the removed COLLATE one.
  assert.deepEqual(coverage(mini, sqliteCorpus, enumeration), {
    missing: ["columnConstraints.Comment"],
    unknown: ["columnConstraints.Collate"],
  });
  const { expression: _expression, ...partial } = sqliteCorpus;
  assert.deepEqual(coverage(grammar, partial, enumeration), {
    missing: ["expression"],
    unknown: [],
  });
});

// ---------------------------------------------------------------------------
// (3) Recursion: ARRAY reads the derived expression wherever an expression is read.

const one = { _tag: "NumericLiteral", value: "1" };
const two = { _tag: "NumericLiteral", value: "2" };
const x = { _tag: "ColumnReference", parts: ["x"] };

/** Reads a CREATE TABLE with mini, and checks that its output is stable. */
const miniCreateTable = (source: string, expected: string) => {
  const value = run(mini.createTable.decode(source));
  const formatted = run(mini.createTable.encode(value));
  assert.equal(formatted, expected);
  assert.deepEqual(run(mini.createTable.decode(formatted)), value);
  assert.equal(run(mini.createTable.encode(run(mini.createTable.decode(formatted)))), formatted);
  return value;
};

test("mini reads ARRAY inside a subquery of a column CHECK", () => {
  const value = miniCreateTable(
    "CREATE TABLE t (x CHECK (x IN (SELECT ARRAY[1, 2])))",
    // The schema keeps the result column name that SQLite derives from its text.
    `CREATE TABLE "t" ("x" CHECK ("x" IN (SELECT ARRAY[1, 2] AS "ARRAY[1, 2]")));`,
  );
  assert.deepEqual(value.columns[0]?.constraints, [
    {
      _tag: "Check",
      expression: {
        _tag: "InQueryExpression",
        operand: x,
        operator: "IN",
        query: {
          _tag: "SelectQuery",
          columns: [
            {
              _tag: "ExpressionColumn",
              alias: "ARRAY[1, 2]",
              expression: { _tag: "ArrayExpression", elements: [one, two] },
            },
          ],
        },
      },
    },
  ]);
});

test("mini reads ARRAY in DEFAULT, GENERATED and nested ARRAY", () => {
  const value = miniCreateTable(
    "CREATE TABLE t (x DEFAULT (ARRAY[1, ARRAY[2]]), y AS (ARRAY[x, ARRAY[ARRAY[x]]]) STORED)",
    `CREATE TABLE "t" ("x" DEFAULT (ARRAY[1, ARRAY[2]]), "y" GENERATED ALWAYS AS (ARRAY["x", ARRAY[ARRAY["x"]]]) STORED);`,
  );
  assert.deepEqual(value.columns[0]?.constraints, [
    {
      _tag: "Default",
      value: {
        _tag: "ArrayExpression",
        elements: [one, { _tag: "ArrayExpression", elements: [two] }],
      },
    },
  ]);
  assert.deepEqual(value.columns[1]?.constraints[0], {
    _tag: "Generated",
    expression: {
      _tag: "ArrayExpression",
      elements: [
        x,
        {
          _tag: "ArrayExpression",
          elements: [{ _tag: "ArrayExpression", elements: [x] }],
        },
      ],
    },
    storage: "STORED",
  });
  // DEFAULT writes a constant ARRAY in parentheses, and rejects one that reads a column.
  for (const source of [
    "CREATE TABLE t (x DEFAULT ARRAY[1])",
    "CREATE TABLE t (x DEFAULT (ARRAY[x]))",
    "CREATE TABLE t (x DEFAULT (ARRAY[1, ARRAY[?]]))",
  ]) {
    assert.ok(!accepts(mini.createTable.decode(source)), source);
  }
  // A member's precedence is data: ARRAY binds as a primary operand.
  miniCreateTable(
    "CREATE TABLE t (x CHECK (-ARRAY[1] || ARRAY[2 + 3] COLLATE nocase))",
    `CREATE TABLE "t" ("x" CHECK (-ARRAY[1] || ARRAY[2 + 3] COLLATE "nocase"));`,
  );
});

/** Reads one schema statement with mini, and checks that its output is stable. */
const miniStatement = (source: string, expected: string) => {
  const value = run(mini.schema.decode(source));
  const formatted = run(mini.schema.encode(value));
  assert.equal(formatted, expected);
  assert.deepEqual(run(mini.schema.decode(formatted)), value);
  assert.equal(run(mini.schema.encode(run(mini.schema.decode(formatted)))), formatted);
  assert.equal(value.length, 1);
  const [statement] = value;
  assert.ok(statement);
  return statement;
};
const array = (...elements: readonly unknown[]) => ({ _tag: "ArrayExpression", elements });
const a = { _tag: "ColumnReference", parts: ["a"] };
const newA = { _tag: "ColumnReference", parts: ["NEW", "a"] };
/** `ARRAY[a] <> ARRAY[n]`, which the formatter writes with `!=`. */
const arraysDiffer = (left: unknown, right: unknown) => ({
  _tag: "BinaryExpression",
  left: array(left),
  operator: "!=",
  right: array(right),
});
/** `SELECT ARRAY[a] AS b FROM t WHERE ARRAY[a] <> ARRAY[2]`. */
const arrayQuery = {
  _tag: "SelectQuery",
  columns: [{ _tag: "ExpressionColumn", alias: "b", expression: array(a) }],
  from: [{ table: { name: "t" } }],
  where: arraysDiffer(a, two),
};

test("mini reads ARRAY in CREATE INDEX, VIEW, TRIGGER and TABLE AS", () => {
  const index = miniStatement(
    "CREATE INDEX i ON t (ARRAY[a, 1] DESC) WHERE ARRAY[a] <> ARRAY[1];",
    `CREATE INDEX "i" ON "t" (ARRAY["a", 1] DESC) WHERE ARRAY["a"] != ARRAY[1];`,
  );
  assert.ok(index._tag === "CreateIndex");
  assert.deepEqual(index.terms, [{ direction: "DESC", expression: array(a, one) }]);
  assert.deepEqual(index.where, arraysDiffer(a, one));

  const view = miniStatement(
    "CREATE VIEW v AS SELECT ARRAY[a] AS b FROM t WHERE ARRAY[a] <> ARRAY[2];",
    `CREATE VIEW "v" AS SELECT ARRAY["a"] AS "b" FROM "t" WHERE ARRAY["a"] != ARRAY[2];`,
  );
  assert.ok(view._tag === "CreateView");
  assert.deepEqual(view.query, arrayQuery);

  const tableAsSource =
    "CREATE TABLE t2 AS SELECT ARRAY[a] AS b FROM t WHERE ARRAY[a] <> ARRAY[2];";
  const tableAs = miniStatement(
    tableAsSource,
    `CREATE TABLE "t2" AS SELECT ARRAY["a"] AS "b" FROM "t" WHERE ARRAY["a"] != ARRAY[2];`,
  );
  assert.ok(tableAs._tag === "CreateTableAs");
  assert.deepEqual(tableAs.query, arrayQuery);
  // The single-statement codec reads the same CREATE TABLE AS.
  assert.deepEqual(run(mini.createTableStatement.decode(tableAsSource)), tableAs);

  const trigger = miniStatement(
    "CREATE TRIGGER g AFTER INSERT ON t WHEN ARRAY[NEW.a] <> ARRAY[1] BEGIN " +
      "UPDATE u SET b = ARRAY[NEW.a] WHERE ARRAY[b] IS NOT NULL; " +
      "INSERT INTO u (b) SELECT ARRAY[1] AS b; DELETE FROM u WHERE b = ARRAY[2]; " +
      "SELECT ARRAY[3] AS c; END;",
    `CREATE TRIGGER "g" AFTER INSERT ON "t" WHEN ARRAY["NEW"."a"] != ARRAY[1] BEGIN ` +
      `UPDATE "u" SET "b" = ARRAY["NEW"."a"] WHERE ARRAY["b"] IS NOT NULL; ` +
      `INSERT INTO "u" ("b") SELECT ARRAY[1] AS "b"; DELETE FROM "u" WHERE "b" = ARRAY[2]; ` +
      `SELECT ARRAY[3] AS "c"; END;`,
  );
  assert.ok(trigger._tag === "CreateTrigger");
  assert.deepEqual(trigger.when, arraysDiffer(newA, one));
  const b = { _tag: "ColumnReference", parts: ["b"] };
  const selectArray = (value: unknown, alias: string) => ({
    _tag: "SelectQuery",
    columns: [{ _tag: "ExpressionColumn", alias, expression: array(value) }],
  });
  assert.deepEqual(trigger.actions, [
    {
      _tag: "TriggerUpdate",
      value: {
        assignments: [{ column: "b", value: array(newA) }],
        conflict: undefined,
        table: "u",
        where: {
          _tag: "BinaryExpression",
          left: array(b),
          operator: "IS NOT",
          right: { _tag: "NullLiteral" },
        },
      },
    },
    {
      _tag: "TriggerInsert",
      value: { columns: ["b"], conflict: undefined, source: selectArray(one, "b"), table: "u" },
    },
    {
      _tag: "TriggerDelete",
      value: {
        table: "u",
        where: { _tag: "BinaryExpression", left: b, operator: "=", right: array(two) },
      },
    },
    { _tag: "TriggerSelect", value: selectArray({ _tag: "NumericLiteral", value: "3" }, "c") },
  ]);
});

test("SQLite rejects ARRAY in CREATE INDEX, VIEW, TRIGGER and TABLE AS, or reads another tree", () => {
  for (const source of [
    "CREATE INDEX i ON t (ARRAY[a, 1]);",
    "CREATE INDEX i ON t (a) WHERE ARRAY[a] <> ARRAY[1];",
    "CREATE TRIGGER g AFTER INSERT ON t WHEN ARRAY[NEW.a] <> ARRAY[1] BEGIN SELECT 1; END;",
    "CREATE TRIGGER g AFTER INSERT ON t BEGIN DELETE FROM u WHERE b = ARRAY[2]; END;",
    "CREATE VIEW v AS SELECT ARRAY[a] AS b FROM t;",
    "CREATE TABLE t2 AS SELECT 1 WHERE ARRAY[1] = 1;",
  ]) {
    assert.ok(!accepts(schema.decode(source)), source);
    assert.ok(!accepts(grammar.schema.decode(source)), source);
    assert.ok(accepts(mini.schema.decode(source)), source);
  }
  // In a result column, SQLite reads `ARRAY[1]` as the column ARRAY with the
  // bracket-quoted alias `1`: the same text, another tree.
  for (const source of [
    "CREATE VIEW v AS SELECT ARRAY[1];",
    "CREATE TABLE t2 AS SELECT ARRAY[1];",
    "CREATE TRIGGER g AFTER INSERT ON t BEGIN SELECT ARRAY[1]; END;",
  ]) {
    const sqliteText = run(schema.encode(run(schema.decode(source))));
    const miniText = run(mini.schema.encode(run(mini.schema.decode(source))));
    assert.match(sqliteText, /SELECT "ARRAY" AS "1"/, source);
    assert.match(miniText, /SELECT ARRAY\[1\] AS "ARRAY\[1\]"/, source);
  }
});

test("SQLite rejects ARRAY and COMMENT, and mini rejects the COLLATE column constraint", () => {
  // In a result column, SQLite reads `ARRAY [1, 2]` as the column ARRAY with
  // the bracket-quoted alias `1, 2`: the same text, another tree.
  const recursion = "CREATE TABLE t (x CHECK (x IN (SELECT ARRAY[1, 2])))";
  const sqliteValue = run(createTable.decode(recursion));
  const check = sqliteValue.columns[0]?.constraints[0];
  assert.ok(check?._tag === "Check" && check.expression._tag === "InQueryExpression");
  assert.deepEqual(check.expression.query, {
    _tag: "SelectQuery",
    columns: [
      {
        _tag: "ExpressionColumn",
        alias: "1, 2",
        expression: { _tag: "ColumnReference", parts: ["ARRAY"] },
      },
    ],
  });
  assert.notDeepEqual(run(mini.createTable.decode(recursion)), sqliteValue);
  for (const source of [
    "CREATE TABLE t (x CHECK (x IN (SELECT 1 WHERE ARRAY[1, 2])))",
    "CREATE TABLE t (x DEFAULT (ARRAY[1]))",
    "CREATE TABLE t (x AS (ARRAY[x]))",
    "CREATE TABLE t (x NOT NULL COMMENT 'a')",
    "CREATE TABLE t (x, CHECK (ARRAY[x]))",
  ]) {
    assert.ok(!accepts(createTable.decode(source)), source);
    assert.ok(!accepts(grammar.createTable.decode(source)), source);
    assert.ok(accepts(mini.createTable.decode(source)), source);
  }
  for (const source of [
    "CREATE TABLE t (x COLLATE nocase)",
    "CREATE TABLE t (x TEXT NOT NULL COLLATE nocase COMMENT 'a')",
  ]) {
    assert.ok(!accepts(mini.createTable.decode(source)), source);
  }
  // The COLLATE expression is not the column constraint: mini keeps it.
  assert.ok(accepts(mini.createTable.decode("CREATE TABLE t (x CHECK (x COLLATE nocase = 'a'))")));
  assert.ok(accepts(createTable.decode("CREATE TABLE t (x COLLATE nocase)")));
});

// ---------------------------------------------------------------------------
// (4) Coexistence.

test("SQLite, mini and two independently overridden mini instances coexist", () => {
  const full = makeMini();
  // Adds only COMMENT, over the SQLite expression.
  const commentOnly = sqliteGrammar({
    columnConstraints: (base) => ({ ...base, Comment: commentConstraint }),
  });
  // Adds only ARRAY, and keeps the SQLite column constraints.
  const arrayOnly = sqliteGrammar({ primaryExpressions: miniExpressions });
  const instances = { arrayOnly, commentOnly, full, mini, sqlite: grammar };

  // Which instances accept each form.
  const forms = [
    { accepted: ["arrayOnly", "full", "mini"], source: "CREATE TABLE t (x CHECK (ARRAY[x]));" },
    {
      accepted: ["commentOnly", "full", "mini"],
      source: "CREATE TABLE t (x NOT NULL COMMENT 'a');",
    },
    {
      accepted: ["arrayOnly", "commentOnly", "sqlite"],
      source: "CREATE TABLE t (x COLLATE nocase);",
    },
    {
      accepted: ["arrayOnly", "commentOnly", "full", "mini", "sqlite"],
      source: `CREATE TABLE t (x INTEGER PRIMARY KEY, y DEFAULT (1 + 2) CHECK (y IN (SELECT 1)));`,
    },
    { accepted: ["full", "mini"], source: "CREATE TABLE t (x DEFAULT (ARRAY[1]) COMMENT 'a');" },
  ];
  const tables = new Map(
    Object.entries(instances).map(([name, instance]) => {
      const table = rulesOf(instance, enumeration).get("createTable");
      assert.ok(table, name);
      return [name, table];
    }),
  );
  // Interleave parses and formats across instances, twice, in both orders.
  for (const order of [[...tables], [...tables].toReversed()]) {
    for (const { accepted, source } of forms) {
      for (const [name, table] of order) {
        const result = Effect.runSync(Effect.result(table.decode(source)));
        assert.equal(Result.isSuccess(result), accepted.includes(name), `${name}: ${source}`);
        if (Result.isSuccess(result)) {
          const formatted = run(table.encode(result.success));
          assert.equal(run(table.encode(run(table.decode(formatted)))), formatted, name);
          if (name === "sqlite") {
            assert.equal(formatted, format(createTable, source), source);
          }
        }
      }
    }
  }

  // Each assembly is an independent frozen record.
  assertIndependent(instances, ["expression", "columnConstraint"]);
  assert.deepEqual(Object.keys(full.columnConstraints), Object.keys(mini.columnConstraints));
  assert.ok(!Object.hasOwn(full.columnConstraints, "Collate"));
  assert.ok(Object.hasOwn(commentOnly.columnConstraints, "Collate"));
  assert.ok(!Object.hasOwn(arrayOnly.columnConstraints, "Comment"));

  // The ARRAY codec of the fixture reads the same nodes as the assembled one.
  const array = document(arrayExpression(arrayOnly.expression));
  assert.deepEqual(
    run(array.decode("ARRAY[1, 2]")),
    run(document(arrayOnly.expression).decode("ARRAY[1, 2]")),
  );

  // The SQLite output of the full corpus is byte-identical, and the shared
  // module-level state is untouched.
  isolation.assertUnchanged();
  assert.ok(isolation.corpus.size > 100, `corpus size ${isolation.corpus.size}`);
  assert.ok(
    [...isolation.corpus.values()].filter((output) => !output.startsWith("rejected: ")).length >
      100,
  );
});

test("the mini-dialect uses public entry points only, and SQLite does not know it", () => {
  const fixture = readFileSync(new URL("mini-dialect.ts", fixtures), "utf8");
  const specifiers = [...fixture.matchAll(/\bfrom "([^"]+)"/g)].map((match) => match[1]);
  assert.ok(specifiers.length > 0);
  for (const specifier of specifiers) {
    assert.ok(
      ["@uncutsql/codec", "@uncutsql/sqlite", "@uncutsql/sqlite/tokens"].includes(specifier ?? ""),
      `${specifier} is not a public entry point`,
    );
  }
  const source = new URL("../src/", import.meta.url);
  for (const file of globSync("**/*.ts", { cwd: source })) {
    assert.ok(
      !readFileSync(new URL(file, source), "utf8").includes("mini-dialect"),
      `${file} references the mini-dialect`,
    );
  }
});
