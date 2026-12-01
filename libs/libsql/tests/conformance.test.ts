// Conformance checks of ADR 0017 Decision 7 for the libSQL grammar: SQLite's rule corpus plus
// libSQL's inputs for the changed rules, isolation of SQLite's output from the libSQL assembly,
// and independence from a second libSQL grammar and from SQLite's.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { assertIndependent, captureIsolation, grammarConformance } from "@uncutsql/conformance";
import type { Enumeration, RuleFixture } from "@uncutsql/conformance";
import { grammar as sqlite, schema as sqliteSchema, sqliteTableOptions } from "@uncutsql/sqlite";
import { extend, schemas, sqliteCorpus } from "@uncutsql/sqlite/conformance";

// ---------------------------------------------------------------------------
// The snapshot, taken before the libSQL grammar exists in this process.

const randomRowid = `CREATE TABLE "t" ("id" INTEGER PRIMARY KEY, "a" TEXT NOT NULL) RANDOM ROWID`;
const strictRandom = `CREATE TABLE "t" ("id" INTEGER PRIMARY KEY, "a" TEXT) STRICT, RANDOM ROWID`;
const raiseTrigger = `CREATE TRIGGER "g" BEFORE INSERT ON "t" BEGIN SELECT RAISE(ABORT, 'no'); END`;
const raiseExpression = `CREATE TRIGGER "g" BEFORE INSERT ON "t" BEGIN SELECT RAISE(ABORT, 'no: ' || NEW."a"); END`;
const separatorCheck = `CREATE TABLE "t" ("a" INTEGER CHECK ("a" < 1_000))`;
const separatorDefault = `CREATE TABLE "t" ("a" INTEGER DEFAULT 1_000)`;

/** The libSQL inputs whose SQLite reading must not change once the libSQL grammar is built. */
const libsqlSources = [
  randomRowid,
  strictRandom,
  raiseTrigger,
  raiseExpression,
  separatorCheck,
  separatorDefault,
];

const format = (source: string): string => {
  const result = Effect.runSync(Effect.result(sqliteSchema.decode(source)));
  return Result.isSuccess(result)
    ? Effect.runSync(sqliteSchema.encode(result.success))
    : `rejected: ${String(result.failure)}`;
};

const isolation = captureIsolation({
  corpus: () =>
    new Map([
      ...schemas.map((fixture) => [fixture.file, format(fixture.text)] as const),
      ...libsqlSources.map((source) => [source, format(`${source};`)] as const),
    ]),
  sharedState: () => ({
    sqliteOptions: [...sqliteTableOptions],
    sqliteTableOptions: [...sqlite.tableOptions],
  }),
});

const { grammar, libsqlGrammar } = await import("../src/index.ts");

// ---------------------------------------------------------------------------
// The corpus: SQLite's, plus libSQL's inputs for table options, numeric literals, RAISE and
// DEFAULT.

const enumeration: Enumeration = { data: ["lexicon", "tableOptions"], nested: ["lexical"] };

const tables: Partial<RuleFixture> = {
  accepted: [`${randomRowid};`, `${strictRandom};`, `create table t (a) random  rowid, strict;`],
  rejected: [`${separatorCheck};`, `${separatorDefault};`, `CREATE TABLE t (a) RANDOM;`],
};
const bodies: Partial<RuleFixture> = {
  accepted: [randomRowid, strictRandom],
  rejected: [separatorCheck, separatorDefault, `CREATE TABLE t (a) ROWID RANDOM`],
};

const libsqlCorpus = extend(sqliteCorpus, {
  columnConstraint: {
    accepted: ["DEFAULT 0x10", "CHECK (a < 1000)"],
    rejected: ["DEFAULT 1_000", "CHECK (a < 1_000)"],
  },
  "columnConstraints.Check": { rejected: ["CHECK (a < 1_000)"] },
  "columnConstraints.Default": {
    accepted: ["DEFAULT 1000", "DEFAULT -1.5e3", "DEFAULT 0xFF", "DEFAULT (1 + 2)"],
    rejected: [
      "DEFAULT 1_000",
      "DEFAULT -1_000",
      "DEFAULT +0.0_1",
      "DEFAULT 0xF_F",
      "DEFAULT (1_000)",
    ],
  },
  "columnConstraints.Generated": { rejected: ["AS (a * 1_000)"] },
  columnDefinition: { rejected: [`"a" INTEGER DEFAULT 1_000`] },
  createTable: tables,
  createTableBodyGrammar: bodies,
  createTableGrammar: tables,
  createTableStatement: tables,
  createTableStatementBodyGrammar: bodies,
  createTableStatementGrammar: tables,
  expression: {
    accepted: ["RAISE(ABORT, 'no')", "RAISE(IGNORE)", "RAISE(FAIL, a)", "1000 + 0x1F + 1e3"],
    rejected: [
      "1_000",
      "-1_000",
      "0x1_F",
      "1e1_0",
      "RAISE(ABORT, 'no: ' || a)",
      "RAISE(FAIL, a.b)",
      "RAISE(ROLLBACK, NULL)",
    ],
  },
  query: { rejected: ["SELECT 1_000"] },
  schema: {
    accepted: [`${strictRandom};\n${raiseTrigger};`],
    rejected: [`${raiseExpression};`, `${separatorCheck};`],
  },
  schemaGrammar: { accepted: [`${randomRowid};`], rejected: [`${raiseExpression};`] },
  "statements.TABLE.codec": { accepted: [randomRowid], rejected: [separatorDefault] },
  "statements.TRIGGER.codec": { accepted: [raiseTrigger], rejected: [raiseExpression] },
  tableConstraint: { rejected: ["CHECK (a > 1_0)"] },
});

grammarConformance("libSQL", grammar, libsqlCorpus, enumeration);

// ---------------------------------------------------------------------------
// Isolation and independence.

test("libSQL: building and using the libSQL grammar leaves SQLite's output byte-identical", () => {
  libsqlGrammar();
  for (const source of libsqlSources) {
    Effect.runSync(Effect.result(grammar.schema.decode(`${source};`)));
  }
  isolation.assertUnchanged();
  // SQLite still refuses RANDOM ROWID, and reads digit separators and RAISE expressions.
  assert.match(isolation.corpus.get(randomRowid) ?? "", /^rejected/);
  for (const source of [raiseExpression, separatorCheck, separatorDefault]) {
    assert.doesNotMatch(isolation.corpus.get(source) ?? "", /^rejected/, source);
  }
  assert.ok(isolation.corpus.size >= schemas.length + libsqlSources.length);
});

test("libSQL: grammars are independent frozen records", () => {
  const second = libsqlGrammar();
  assertIndependent({ default: grammar, second, sqlite }, [
    "expression",
    "schema",
    "createTable",
    "createTableStatement",
    "columnConstraint",
    "columnConstraints",
    "tableConstraint",
    "tableOptions",
    "statements",
    "lexical",
    "lexicon",
  ]);
  assert.deepEqual(second.tableOptions, grammar.tableOptions);
  assert.deepEqual(grammar.tableOptions, ["WITHOUT ROWID", "STRICT", "RANDOM ROWID"]);
  assert.deepEqual(sqlite.tableOptions, ["WITHOUT ROWID", "STRICT"]);
  assert.deepEqual(Object.keys(grammar.columnConstraints), Object.keys(sqlite.columnConstraints));
});
