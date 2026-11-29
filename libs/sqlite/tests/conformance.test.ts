// Conformance checks of ADR 0002 (Decision 5) for the SQLite grammar and the
// test-only mini-dialect: round-trip symmetry for every rule, JSON restoration,
// recursion through the derived expression, and coexistence in one process.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { columnConstraint } from "../src/codecs/column-constraint.ts";
import { binaryPrecedence, unaryPrecedence } from "../src/codecs/expression/operators.ts";
import { subqueryRules } from "../src/codecs/expression/sqlite-members.ts";
import { orderingTerm } from "../src/codecs/ordering-term.ts";
import { queryRules } from "../src/codecs/query/query.ts";
import { tableOptions } from "../src/codecs/table-options.ts";
import { columnTypes } from "../src/codecs/type-name.ts";
import {
  columnType,
  createIndex,
  createTable,
  expression,
  grammar,
  schema,
  sqlExpression,
  sqliteGrammar,
  sqlQuery,
  tableReference,
} from "../src/index.ts";
import { contextualNameKeywords, keywords } from "../src/lexer/keywords.ts";
import { trivia } from "../src/tokens.ts";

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
  "previous/table-options/valid": (source) => format(document(tableOptions, trivia), source),
  "previous/table-or-subquery/valid": (source) => format(sqlQuery, `SELECT * FROM ${source}`),
  "previous/table-reference/valid": (source) => format(document(tableReference, trivia), source),
  "previous/type-name/valid": (source) => format(document(columnType, trivia), source),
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

const corpusBefore = formatCorpus();
const stateBefore = sharedState();

// The fixture builds the mini-dialect when it is loaded: load it only now.
const { arrayExpression, commentConstraint, makeMini, mini, miniExpressions } =
  await import("./fixtures/mini-dialect.ts");

// ---------------------------------------------------------------------------
// Helpers.

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const accepts = <A, E>(effect: Effect.Effect<A, E>): boolean =>
  Result.isSuccess(Effect.runSync(Effect.result(effect)));

/** A rule read from a whole source string. */
interface TextRule {
  readonly decode: (source: string) => Effect.Effect<unknown, unknown>;
  readonly encode: (value: unknown) => Effect.Effect<string, unknown>;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null;
const hasCodecMethods = (value: Readonly<Record<string, unknown>>): boolean =>
  typeof value.decode === "function" && typeof value.encode === "function";
/** A whole-source codec, as built by `document`. */
const isDocument = (value: unknown): value is TextRule =>
  isRecord(value) && hasCodecMethods(value) && typeof value.decodeWithSourceMap === "function";
/** A codec read at a cursor. Every grammar codec fails with errors only and requires nothing. */
const isCodec = (value: unknown): value is Codec<unknown, unknown, never> =>
  isRecord(value) && hasCodecMethods(value) && !("decodeWithSourceMap" in value);

/**
 * Adds the codecs of the nested lexical record (`lexical.names.identifier`,
 * `lexical.typeNames.cast`, …). Its function members build rules from their
 * arguments and are skipped.
 */
const addLexicalRules = (rules: Map<string, TextRule>, prefix: string, record: object): void => {
  for (const [member, value] of Object.entries(record)) {
    const name = `${prefix}.${member}`;
    if (typeof value === "function") {
      continue;
    }
    if (isCodec(value)) {
      rules.set(name, document(value));
    } else {
      assert.ok(isRecord(value), `${name} is neither a codec, a factory nor a record`);
      addLexicalRules(rules, name, value);
    }
  }
};

/**
 * The rules of an assembly, by name: every codec field, every codec of a
 * record field (`queries.cte`, `columnConstraints.Check`, …) and every codec of
 * the lexical record. Function fields are classifiers, not rules, and the
 * lexicon is data. Any other field fails the enumeration.
 */
const rulesOf = (assembly: object): ReadonlyMap<string, TextRule> => {
  const rules = new Map<string, TextRule>();
  for (const [name, value] of Object.entries(assembly)) {
    if (typeof value === "function") {
      continue;
    }
    if (name === "lexicon") {
      assert.ok(isRecord(value) && Object.isFrozen(value), "lexicon is frozen data");
      continue;
    }
    if (name === "lexical") {
      assert.ok(isRecord(value) && Object.isFrozen(value), "lexical is a frozen record");
      addLexicalRules(rules, name, value);
      continue;
    }
    if (name === "statements") {
      assert.ok(isRecord(value) && Object.isFrozen(value), "statements is a frozen record");
      for (const [key, member] of Object.entries(value)) {
        assert.ok(isRecord(member) && isCodec(member["codec"]), `${name}.${key} has a codec`);
        rules.set(`${name}.${key}.codec`, document(member["codec"]));
      }
      continue;
    }
    if (isDocument(value)) {
      rules.set(name, value);
    } else if (isCodec(value)) {
      rules.set(name, document(value));
    } else if (isRecord(value)) {
      for (const [member, codec] of Object.entries(value)) {
        assert.ok(isCodec(codec), `${name}.${member} is not a codec`);
        rules.set(`${name}.${member}`, document(codec));
      }
    } else {
      assert.fail(`${name} is neither a rule nor a classifier`);
    }
  }
  return rules;
};

/** Accepted and rejected inputs for one rule. */
interface RuleFixture {
  readonly accepted: readonly string[];
  readonly rejected: readonly string[];
}
type Corpus = Readonly<Record<string, RuleFixture>>;

/** The rules without a fixture, and the fixtures without a rule. */
const coverage = (assembly: object, corpus: Corpus) => {
  const rules = [...rulesOf(assembly).keys()];
  return {
    missing: rules.filter((rule) => !Object.hasOwn(corpus, rule)).toSorted(),
    unknown: Object.keys(corpus)
      .filter((rule) => !rules.includes(rule))
      .toSorted(),
  };
};

/**
 * The table-driven harness. Every rule of the assembly needs a fixture with
 * accepted and rejected inputs. Each accepted input must satisfy
 * decode → encode → decode equality, formatting stability, and JSON restoration.
 */
const conformance = (name: string, assembly: object, corpus: Corpus): void => {
  const rules = rulesOf(assembly);
  test(`${name}: every rule has a fixture with accepted and rejected inputs`, () => {
    assert.ok(rules.size > 0);
    assert.deepEqual(coverage(assembly, corpus), { missing: [], unknown: [] });
    for (const [rule, fixture] of Object.entries(corpus)) {
      assert.ok(fixture.accepted.length > 0, `${rule} has no accepted input`);
      assert.ok(fixture.rejected.length > 0, `${rule} has no rejected input`);
    }
  });
  for (const [rule, codec] of rules) {
    const fixture = corpus[rule];
    test(`${name}: ${rule} round-trips symmetrically and rejects invalid input`, () => {
      assert.ok(fixture, `${rule} has no fixture`);
      for (const source of fixture.accepted) {
        const decoded = run(codec.decode(source));
        const formatted = run(codec.encode(decoded));
        const reparsed = run(codec.decode(formatted));
        assert.deepEqual(reparsed, decoded, `${rule}: decode → encode → decode of ${source}`);
        assert.equal(run(codec.encode(reparsed)), formatted, `${rule}: formatting of ${source}`);
      }
      for (const source of fixture.rejected) {
        assert.ok(!accepts(codec.decode(source)), `${rule} accepts ${source}`);
      }
    });
    test(`${name}: ${rule} ASTs survive JSON and encode to the same text`, () => {
      assert.ok(fixture, `${rule} has no fixture`);
      for (const source of fixture.accepted) {
        const decoded = run(codec.decode(source));
        const restored: unknown = JSON.parse(JSON.stringify(decoded));
        assert.equal(run(codec.encode(restored)), run(codec.encode(decoded)), source);
      }
    });
  }
};

// ---------------------------------------------------------------------------
// Fixture corpora.

const query = {
  accepted: [
    "SELECT a, b + 1 AS c FROM t WHERE a IN (SELECT x FROM u) ORDER BY a DESC LIMIT 2",
    "WITH c AS (SELECT 1 AS n) SELECT n FROM c UNION ALL VALUES (2)",
  ],
  rejected: ["SELECT", "SELECT 1 FROM", "SELECT 1 UNION"],
};
const createTableSource = `CREATE TABLE "t" ("id" INTEGER PRIMARY KEY, "a" TEXT NOT NULL DEFAULT 'x' CHECK ("a" <> ''), UNIQUE ("a"))`;
const createTableAsSource = `CREATE TABLE "t2" AS SELECT 1 AS "n"`;

/** Inputs that both the SQLite grammar and the mini-dialect read the same way. */
const shared: Corpus = {
  columnConstraint: {
    accepted: ["NOT NULL", `CONSTRAINT "c" CHECK (a > 0)`, "DEFAULT -1", "DEFAULT (1 + 2)"],
    rejected: ["NOT", "CHECK a", "DEFAULT (a)"],
  },
  "columnConstraints.Check": {
    accepted: ["CHECK (a > 0 AND b IN (1, 2))"],
    rejected: ["CHECK a > 0", "CHECK ()"],
  },
  "columnConstraints.Default": {
    accepted: ["DEFAULT 1", "DEFAULT 'a'", "DEFAULT CURRENT_TIME", "DEFAULT (1 + abs(-2))"],
    rejected: ["DEFAULT (a)", "DEFAULT", "DEFAULT (?)"],
  },
  "columnConstraints.Generated": {
    accepted: ["GENERATED ALWAYS AS (a + 1) STORED", "AS (a * 2)"],
    rejected: ["GENERATED ALWAYS AS a", "AS ()"],
  },
  "columnConstraints.NotNull": {
    accepted: ["NOT NULL", "NOT NULL ON CONFLICT IGNORE"],
    rejected: ["NOT", "NULL NOT"],
  },
  "columnConstraints.PrimaryKey": {
    accepted: ["PRIMARY KEY", "PRIMARY KEY DESC AUTOINCREMENT"],
    rejected: ["PRIMARY", "KEY PRIMARY"],
  },
  "columnConstraints.References": {
    accepted: [`REFERENCES "u" ("id") ON DELETE CASCADE`],
    rejected: ["REFERENCES", "REFERENCES (id)"],
  },
  "columnConstraints.Unique": {
    accepted: ["UNIQUE", "UNIQUE ON CONFLICT REPLACE"],
    rejected: ["UNIQ", "UNIQUE ON"],
  },
  columnDefinition: {
    accepted: [`"a" INTEGER NOT NULL DEFAULT 0`, `"b"`, `"c" VARCHAR(10) UNIQUE`],
    rejected: [`"a" INTEGER NOT`, `"a" DEFAULT`],
  },
  createTable: {
    accepted: [`${createTableSource};`, `CREATE TEMP TABLE IF NOT EXISTS "t" ("a") STRICT;`],
    rejected: [`CREATE TABLE "t";`, `${createTableAsSource};`],
  },
  createTableBodyGrammar: {
    accepted: [createTableSource],
    rejected: [`${createTableSource};`, createTableAsSource],
  },
  createTableGrammar: {
    accepted: [`${createTableSource};`],
    rejected: [`CREATE TABLE "t" ()`, `${createTableAsSource};`],
  },
  createTableStatement: {
    accepted: [`${createTableSource};`, `${createTableAsSource};`],
    rejected: [`CREATE TABLE "t";`, `CREATE TABLE "t" AS;`],
  },
  createTableStatementBodyGrammar: {
    accepted: [createTableSource, createTableAsSource],
    rejected: [`${createTableSource};`, `CREATE TABLE "t" AS`],
  },
  createTableStatementGrammar: {
    accepted: [`${createTableSource};`, `${createTableAsSource};`],
    rejected: [`CREATE TABLE "t" ();`, `CREATE "t" ("a");`],
  },
  expression: {
    accepted: [
      "a + 1 * 2",
      "CASE WHEN a THEN 1 ELSE 2 END",
      "x IN (SELECT 1) AND EXISTS (SELECT 2)",
      "-(1 + 2) COLLATE nocase",
      "sum(a) OVER (PARTITION BY b ORDER BY c)",
    ],
    rejected: ["1 +", "CASE END", "(1, "],
  },
  "lexical.aliases.resultAlias": {
    accepted: ["AS x", "x", `AS "x"`],
    rejected: ["AS", "AS select", "FROM"],
  },
  "lexical.aliases.sourceAlias": {
    accepted: ["AS x", "x"],
    rejected: ["AS", "LEFT", "AS select"],
  },
  "lexical.constraintLabels.constraintLabel": {
    accepted: [`CONSTRAINT "c"`, "CONSTRAINT c"],
    rejected: ["CONSTRAINT", "c", "CONSTRAINT select"],
  },
  "lexical.createHeaders.TABLE": {
    accepted: [`CREATE TABLE "t"`, `CREATE TEMP TABLE IF NOT EXISTS "s"."t"`],
    rejected: [`CREATE VIEW "v"`, "CREATE TABLE", "CREATE TABLE select"],
  },
  "lexical.createHeaders.TRIGGER": {
    accepted: [`CREATE TRIGGER "g"`, `CREATE TEMP TRIGGER IF NOT EXISTS "main"."g"`],
    rejected: ["CREATE TRIGGER", `CREATE VIEW "g"`],
  },
  "lexical.createHeaders.VIEW": {
    accepted: [`CREATE VIEW "v"`, "CREATE TEMPORARY VIEW IF NOT EXISTS v"],
    rejected: [`CREATE TABLE "t"`, "CREATE VIEW select"],
  },
  "lexical.foreignKeyClause": {
    accepted: [
      `REFERENCES "u"`,
      `REFERENCES "u" ("a", "b") ON DELETE SET NULL ON UPDATE CASCADE MATCH SIMPLE DEFERRABLE INITIALLY DEFERRED`,
    ],
    rejected: ["REFERENCES", `REFERENCES "u" ()`, "REFERENCES select"],
  },
  "lexical.foreignKeyOption": {
    accepted: ["ON DELETE CASCADE", "ON UPDATE NO ACTION", "MATCH FULL"],
    rejected: ["ON DELETE", "MATCH", "ON INSERT CASCADE"],
  },
  "lexical.indexedColumn": {
    accepted: [`"a"`, `"a" COLLATE "nocase" DESC`, "a ASC"],
    rejected: ["select", `"a" COLLATE`, "CAST"],
  },
  "lexical.indexHint": {
    accepted: [`INDEXED BY "i"`, "NOT INDEXED"],
    rejected: ["INDEXED", "NOT", "INDEXED BY select"],
  },
  "lexical.names.collationName": {
    accepted: ["nocase", `"nocase"`, "'x'"],
    rejected: ["select", "LEFT", "1"],
  },
  "lexical.names.functionName": {
    accepted: ["abs", `"abs"`, "replace"],
    rejected: ["select", "CAST", "'x'"],
  },
  "lexical.names.identifier": {
    accepted: ["a", `"a"`, "[a]", "`a`"],
    rejected: ["select", "'a'", "abort"],
  },
  "lexical.names.nameIdentifier": {
    accepted: ["a", `"a"`, "'a'", "abort"],
    rejected: ["select", "1"],
  },
  "lexical.names.qualifierName": {
    accepted: ["a", `"a"`, "abort"],
    rejected: ["select", "RAISE"],
  },
  "lexical.names.tableKeyColumnName": {
    accepted: ["a", `"a"`, "abort"],
    rejected: ["select", "CAST"],
  },
  "lexical.names.typeWordName": {
    accepted: ["INT", `"x"`, "'x'", "abort"],
    rejected: ["select", "LEFT"],
  },
  "lexical.tableReference": {
    accepted: [`"t"`, `"main"."t"`, "t", `"a.b"`],
    rejected: ["select", `"a".`],
  },
  "lexical.typeNames.cast": {
    accepted: ["INTEGER", "VARCHAR(10)", "DECIMAL(10, 2)", "UNSIGNED BIG INT"],
    rejected: ["INT(", "select", "INT(1_0)"],
  },
  "lexical.typeNames.columnDeclaration": {
    accepted: ["INTEGER", "VARCHAR(10)", "GENERATED"],
    rejected: ["GENERATED ALWAYS AS", "INT(", "select"],
  },
  "lexical.windowNames.baseWindowName": {
    accepted: ["w", `"w"`],
    rejected: ["PARTITION", "rows", "select"],
  },
  "lexical.windowNames.windowLookaheadName": {
    accepted: ["w", `"w"`, "'w'"],
    rejected: ["FILTER", "select"],
  },
  "lexical.windowNames.windowName": {
    accepted: ["w", `"w"`, "FILTER"],
    rejected: ["select", "1"],
  },
  "lexical.windowNames.windowNameAfterKeyword": {
    accepted: ["w", `"w"`],
    rejected: ["FILTER", "select"],
  },
  "queries.cte": query,
  "queries.from-subquery": query,
  "queries.result": query,
  "queries.schema": query,
  query,
  schema: {
    accepted: [
      `${createTableSource};\nCREATE INDEX "i" ON "t" ("a");\nCREATE VIEW "v" AS SELECT "a" FROM "t";`,
      `${createTableAsSource};`,
    ],
    rejected: [`${createTableSource}\nCREATE INDEX "i" ON "t" ("a");`, "CREATE;"],
  },
  schemaGrammar: {
    accepted: [`${createTableSource};\nCREATE INDEX "i" ON "t" ("a");`],
    rejected: [`${createTableSource}\n${createTableSource}`, "DROP TABLE t;"],
  },
  // Each member reads from CREATE, without terminator, and only its own kind.
  "statements.INDEX.codec": {
    accepted: [`CREATE UNIQUE INDEX "i" ON "t" ("a" DESC) WHERE "a" > 0`],
    rejected: [`CREATE INDEX "i" ON "t" ();`, `CREATE VIEW "v" AS SELECT 1`],
  },
  "statements.TABLE.codec": {
    accepted: [createTableSource, createTableAsSource],
    rejected: [`${createTableSource};`, `CREATE INDEX "i" ON "t" ("a")`],
  },
  "statements.TRIGGER.codec": {
    accepted: [`CREATE TEMP TRIGGER "g" AFTER INSERT ON "t" BEGIN SELECT 1; END`],
    rejected: [`CREATE TRIGGER "g" AFTER INSERT ON "t" BEGIN END`, createTableSource],
  },
  "statements.VIEW.codec": {
    accepted: [`CREATE VIEW "v" AS SELECT "a" FROM "t"`],
    rejected: [`CREATE VIEW "v" AS`, createTableSource],
  },
  tableConstraint: {
    accepted: [`PRIMARY KEY ("a", "b")`, "CHECK (a > 0)", `FOREIGN KEY ("a") REFERENCES "u"`],
    rejected: ["PRIMARY KEY", "CHECK a"],
  },
  "tableConstraints.Check": {
    accepted: ["CHECK (a > 0 AND b IN (1, 2))"],
    rejected: ["CHECK a > 0", "CHECK ()"],
  },
  "tableConstraints.ForeignKey": {
    accepted: [`FOREIGN KEY ("a", "b") REFERENCES "u" ("x", "y") ON DELETE CASCADE`],
    rejected: ["FOREIGN KEY", `FOREIGN KEY ("a")`],
  },
  "tableConstraints.PrimaryKey": {
    accepted: [`PRIMARY KEY ("a" DESC, "b") ON CONFLICT ROLLBACK`],
    rejected: ["PRIMARY KEY", "PRIMARY KEY ()"],
  },
  "tableConstraints.Unique": {
    accepted: [`UNIQUE ("a", "b")`],
    rejected: ["UNIQUE", "UNIQUE ()"],
  },
  tableDefinition: {
    accepted: [`("a" INTEGER, "b" TEXT, UNIQUE ("a"), CHECK ("b" <> ''))`],
    rejected: ["()", `(UNIQUE ("a"))`],
  },
};

/** Adds accepted and rejected inputs to the shared fixture of each rule. */
const extend = (
  base: Corpus,
  additions: Readonly<Record<string, Partial<RuleFixture>>>,
): Record<string, RuleFixture> => {
  const corpus: Record<string, RuleFixture> = { ...base };
  for (const [rule, { accepted = [], rejected = [] }] of Object.entries(additions)) {
    const fixture = corpus[rule] ?? { accepted: [], rejected: [] };
    corpus[rule] = {
      accepted: [...fixture.accepted, ...accepted],
      rejected: [...fixture.rejected, ...rejected],
    };
  }
  return corpus;
};

const arrayTable = `CREATE TABLE "t" ("a" DEFAULT (ARRAY[1, 2]) CHECK ("a" IN (SELECT ARRAY["a"])) COMMENT 'list', CHECK (ARRAY[1] <> ARRAY[2]))`;
/** ARRAY in the expressions and queries of CREATE TABLE AS, INDEX, VIEW and TRIGGER. */
const arrayTableAs = `CREATE TABLE "t2" AS SELECT ARRAY["a"] AS "b" FROM "t" WHERE ARRAY["a"] <> ARRAY[2]`;
const arrayStatements = [
  `CREATE INDEX "i" ON "t" (ARRAY["a", 1] DESC) WHERE ARRAY["a"] <> ARRAY[1]`,
  `CREATE VIEW "v" AS SELECT ARRAY["a"] AS "b" FROM "t" WHERE ARRAY["a"] <> ARRAY[2]`,
  `CREATE TRIGGER "g" AFTER INSERT ON "t" WHEN ARRAY["NEW"."a"] <> ARRAY[1] BEGIN UPDATE "u" SET "b" = ARRAY["NEW"."a"] WHERE ARRAY["b"] IS NOT NULL; END`,
  arrayTableAs,
];
const arraySchema = arrayStatements.map((statement) => `${statement};`).join("\n");

/**
 * A bare `array` in each name position: a table name, a column name, an alias,
 * a qualifier, a type word, a collation, an index hint, a window name and a
 * constraint label. SQLite reads each one; mini reserves ARRAY and rejects them.
 */
const bareArray: Readonly<Record<string, readonly string[]>> = {
  columnConstraint: ["CONSTRAINT array NOT NULL"],
  columnDefinition: ["array INTEGER"],
  createTable: [`CREATE TABLE array ("a");`, `CREATE TABLE "t" (array);`],
  expression: ["array.a + 1", "a COLLATE array", "CAST(a AS array)", "sum(a) OVER array"],
  "lexical.aliases.resultAlias": ["AS array", "array"],
  "lexical.aliases.sourceAlias": ["AS array", "array"],
  "lexical.constraintLabels.constraintLabel": ["CONSTRAINT array"],
  "lexical.indexHint": ["INDEXED BY array"],
  "lexical.names.collationName": ["array"],
  "lexical.names.nameIdentifier": ["array"],
  "lexical.names.qualifierName": ["array"],
  "lexical.names.typeWordName": ["array"],
  "lexical.tableReference": ["array", `"main".array`],
  "lexical.typeNames.cast": ["array"],
  "lexical.windowNames.baseWindowName": ["array"],
  "lexical.windowNames.windowName": ["array"],
  query: [
    "SELECT a AS array FROM t AS array INDEXED BY array",
    "SELECT sum(a) OVER array FROM t WINDOW array AS (ORDER BY a)",
  ],
  tableConstraint: ["CONSTRAINT array CHECK (a)"],
};
/** The same inputs, as accepted or rejected fixtures of each rule. */
const bareArrayFixtures = (accepted: boolean): Record<string, Partial<RuleFixture>> => {
  const fixtures: Record<string, Partial<RuleFixture>> = {};
  for (const rule of Object.keys(bareArray)) {
    const sources = bareArray[rule] ?? [];
    fixtures[rule] = accepted ? { accepted: sources } : { rejected: sources };
  }
  return fixtures;
};

const sqliteCorpus = extend(extend(shared, bareArrayFixtures(true)), {
  columnConstraint: {
    accepted: [`COLLATE "nocase"`],
    rejected: ["COMMENT 'a'", "CHECK (ARRAY[1])"],
  },
  "columnConstraints.Collate": { accepted: [`COLLATE "nocase"`], rejected: ["COLLATE"] },
  // SQLite reads `"a" COMMENT 'x'` as a column with type name `COMMENT 'x'`.
  columnDefinition: {
    accepted: [`"a" TEXT COLLATE "nocase"`],
    rejected: [`"a" NOT NULL COMMENT 'x'`],
  },
  createTable: { rejected: [`${arrayTable};`] },
  createTableStatement: { rejected: [`${arrayTableAs};`] },
  createTableStatementBodyGrammar: { rejected: [arrayTableAs] },
  createTableStatementGrammar: { rejected: [`${arrayTableAs};`] },
  expression: { rejected: ["ARRAY[1, 2]"] },
  // `SELECT ARRAY[1]` is the column `ARRAY` with the bracket-quoted alias `1`.
  query: { rejected: ["SELECT 1 WHERE ARRAY[1] = 1"] },
  schema: { rejected: [`${arrayTable};`, arraySchema, ...arrayStatements] },
  schemaGrammar: { rejected: arrayStatements },
  "tableConstraints.Check": { rejected: ["CHECK (ARRAY[a] IN (SELECT ARRAY[1]))"] },
});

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

conformance("SQLite", grammar, sqliteCorpus);
conformance("mini", mini, miniCorpus);

test("the harness reports rules without a fixture and fixtures without a rule", () => {
  // The SQLite corpus lacks the added COMMENT form and describes the removed COLLATE one.
  assert.deepEqual(coverage(mini, sqliteCorpus), {
    missing: ["columnConstraints.Comment"],
    unknown: ["columnConstraints.Collate"],
  });
  const { expression: _expression, ...partial } = sqliteCorpus;
  assert.deepEqual(coverage(grammar, partial), { missing: ["expression"], unknown: [] });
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
      const table = rulesOf(instance).get("createTable");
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
  for (const [name, instance] of Object.entries(instances)) {
    assert.ok(Object.isFrozen(instance), name);
    assert.ok(Object.isFrozen(instance.queries), name);
    assert.ok(Object.isFrozen(instance.columnConstraints), name);
    assert.throws(() => Object.assign(instance, { expression: grammar.expression }), TypeError);
    for (const [other, peer] of Object.entries(instances)) {
      if (other !== name) {
        assert.notEqual(instance.expression, peer.expression, `${name} and ${other}`);
        assert.notEqual(instance.columnConstraint, peer.columnConstraint, `${name} and ${other}`);
      }
    }
  }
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
  const corpusAfter = formatCorpus();
  assert.ok(corpusBefore.size > 100, `corpus size ${corpusBefore.size}`);
  assert.deepEqual([...corpusAfter.keys()], [...corpusBefore.keys()]);
  for (const [file, output] of corpusBefore) {
    assert.equal(corpusAfter.get(file), output, file);
  }
  assert.ok(
    [...corpusBefore.values()].filter((output) => !output.startsWith("rejected: ")).length > 100,
  );
  assert.deepEqual(sharedState(), stateBefore);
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
