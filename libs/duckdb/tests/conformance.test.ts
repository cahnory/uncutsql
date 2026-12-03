// Conformance checks of ADR 0013 Decision 8 for the DuckDB grammar: every rule has accepted and
// rejected inputs, round-trip symmetry, formatting stability, JSON restoration of the AST, and
// independence of grammar instances. Model conformance joins with the model slice.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document, ParseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";
import {
  assertIndependent,
  captureIsolation,
  grammarConformance,
  modelConformance,
  replayConformance,
} from "@uncutsql/conformance";
import type { RuleCorpus, TextRule } from "@uncutsql/conformance";
import { differences, equivalences, schemas } from "@uncutsql/duckdb/conformance";

import { ddlMessages } from "../src/codecs/create-table/clauses.ts";
import { viewMessages } from "../src/codecs/create-view.ts";
import {
  binaryPrecedence,
  logicalPrecedence,
  precedence,
} from "../src/codecs/expression/precedence.ts";
import { unsupportedMessages } from "../src/codecs/expression/syntax.ts";
import { keywordFunctions, typedLiteralTypes } from "../src/codecs/expression/types.ts";
import { queryMessages } from "../src/codecs/query/types.ts";
import { primitiveTypeNames } from "../src/codecs/type-name.ts";
import {
  dialect,
  duckdbGrammar,
  fromDatabaseSchema,
  grammar,
  schema,
  toDatabaseSchema,
} from "../src/index.ts";
import type { Statement } from "../src/index.ts";
import {
  columnNameKeywords,
  duckdbLexicon,
  reservedKeywords,
  trivia,
  typeFunctionKeywords,
  unreservedKeywords,
} from "../src/tokens.ts";

// ---------------------------------------------------------------------------
// Fixtures and the snapshot taken before any other grammar exists in this process.

const fixtures = new URL("./fixtures/schema/", import.meta.url);
const directories = ["valid", "rejected/invalid", "rejected/out-of-scope"] as const;

/** The `.sql` files of a fixture directory, as paths relative to `fixtures/schema/`. */
const filesOf = (directory: string): readonly string[] =>
  globSync("*.sql", { cwd: new URL(`${directory}/`, fixtures) })
    .map((file) => `${directory}/${file}`)
    .toSorted();

const source = (file: string): string => readFileSync(new URL(file, fixtures), "utf8");

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);

const textRule = <A>(codec: Codec<A>): TextRule => document(codec, trivia) as unknown as TextRule;

/** Decodes and re-encodes `text`, or describes the rejection. */
const format = (rule: TextRule, text: string): string => {
  const result = run(Effect.result(rule.decode(text)));
  return Result.isSuccess(result)
    ? run(rule.encode(result.success))
    : `rejected: ${String(result.failure)}`;
};

/** The output of a schema codec for every fixture file. */
const formatCorpus = (rule: TextRule = textRule(schema)): ReadonlyMap<string, string> =>
  new Map(
    directories.flatMap((directory) =>
      filesOf(directory).map((file) => [file, format(rule, source(file))] as const),
    ),
  );

/** The exported module-level word lists, tables and messages that grammars read. */
const sharedState = () => ({
  binaryPrecedence: Object.entries(binaryPrecedence),
  columnNameKeywords: [...columnNameKeywords],
  ddlMessages: Object.entries(ddlMessages),
  keywordFunctions: [...keywordFunctions],
  lexicon: Object.entries(duckdbLexicon).map(([category, words]) => [category, [...words]]),
  logicalPrecedence: Object.entries(logicalPrecedence),
  precedence: Object.entries(precedence),
  primitiveTypeNames: [...primitiveTypeNames],
  queryMessages: Object.entries(queryMessages),
  reservedKeywords: [...reservedKeywords],
  typedLiteralTypes: [...typedLiteralTypes],
  typeFunctionKeywords: [...typeFunctionKeywords],
  unreservedKeywords: [...unreservedKeywords],
  unsupportedMessages: Object.entries(unsupportedMessages),
  viewMessages: Object.entries(viewMessages),
});

const isolation = captureIsolation({ corpus: () => formatCorpus(), sharedState });

// ---------------------------------------------------------------------------
// The corpus: inputs for every rule of the grammar.

/**
 * `rejected/invalid/` fixtures that start with this comment are refused by the server only: the
 * parser and the model accept them rather than pre-empt the server (ADR 0013 Decision 4, P10).
 */
const serverRefused = "-- server-refused:";

const valid = filesOf("valid");
const refusedByServer = filesOf("rejected/invalid").filter((file) =>
  source(file).startsWith(serverRefused),
);
const rejected = [...filesOf("rejected/invalid"), ...filesOf("rejected/out-of-scope")].filter(
  (file) => !refusedByServer.includes(file),
);

const table = `CREATE TABLE IF NOT EXISTS app.t (id INTEGER PRIMARY KEY, tags VARCHAR[] NOT NULL DEFAULT [], p STRUCT(x INT) REFERENCES app.p, CHECK (id > 0), FOREIGN KEY (id) REFERENCES p (id))`;

const duckdbCorpus: RuleCorpus = {
  columnAttribute: {
    accepted: ["NOT NULL", "DEFAULT 1 + 1", "REFERENCES s.p (id)", "AS (a * 2)"],
    rejected: [
      "CONSTRAINT c CHECK (a > 0)",
      "COLLATE nocase",
      "USING COMPRESSION 'rle'",
      "ON DELETE CASCADE",
      "DEFERRABLE",
      "NOT DEFERRABLE",
      "INITIALLY DEFERRED",
    ],
  },
  "columnAttributes.Check": {
    accepted: ["CHECK (a > 0 AND b IN (1, 2))", "check (a is not null)"],
    rejected: ["CHECK a > 0", "CHECK ()", "CHECK"],
  },
  "columnAttributes.Default": {
    accepted: [
      "DEFAULT 1",
      "DEFAULT -1.5",
      "DEFAULT 'a' || 'b'",
      "DEFAULT TRUE",
      "DEFAULT NULL",
      "DEFAULT CURRENT_TIMESTAMP",
      "DEFAULT (NOT FALSE)",
      "DEFAULT (1 IS NULL)",
      "DEFAULT {'a': [1, 2]}",
      "DEFAULT CAST(1 AS INTEGER[])",
    ],
    rejected: ["DEFAULT", "DEFAULT 'a' COLLATE nocase", "DEFAULT (SELECT 1)"],
  },
  "columnAttributes.Generated": {
    accepted: [
      "GENERATED ALWAYS AS (a + 1) VIRTUAL",
      "AS (a * 2)",
      "as (a) virtual",
      "generated always as (concat(a, 'b'))",
    ],
    rejected: ["AS a", "GENERATED ALWAYS AS ()", "GENERATED AS (a)", "AS (a) STORED"],
  },
  "columnAttributes.NotNull": {
    accepted: ["NOT NULL", "not null"],
    rejected: ["NOT", "NULL NOT"],
  },
  "columnAttributes.Null": {
    accepted: ["NULL", "null"],
    rejected: ["NOT NULL", "NULLS"],
  },
  "columnAttributes.PrimaryKey": {
    accepted: ["PRIMARY KEY", "primary key"],
    rejected: ["PRIMARY", "KEY", "PRIMARY KEY (a)"],
  },
  "columnAttributes.References": {
    accepted: ["REFERENCES p", "REFERENCES p (id)", 'references "S".p ("Id")'],
    rejected: ["REFERENCES", "REFERENCES p (a, b)", "REFERENCES a.b.c", "REFERENCES p ()"],
  },
  "columnAttributes.Unique": {
    accepted: ["UNIQUE", "unique"],
    rejected: ["UNIQUE (a)", "UNIQUE KEY"],
  },
  columnDefinition: {
    accepted: [
      "a INTEGER",
      "\"Mixed Case\" VARCHAR NOT NULL DEFAULT ''",
      "b INTEGER GENERATED ALWAYS AS (a + 1) VIRTUAL",
      "c STRUCT(k MAP(VARCHAR, INTEGER[])) NULL CHECK (c IS NOT NULL) UNIQUE PRIMARY KEY",
      "generated INTEGER REFERENCES p (id)",
    ],
    rejected: [
      "a",
      "select INTEGER",
      "a INTEGER NOT",
      "b AS (a + 1)",
      "b GENERATED ALWAYS AS (a + 1)",
      "a INTEGER AS (1) NOT NULL",
      "a INTEGER DEFAULT 1 DEFAULT 2",
      "a INTEGER PRIMARY KEY PRIMARY KEY",
      "a VARCHAR(10)",
    ],
  },
  createIndex: {
    accepted: [
      "CREATE INDEX i ON t (a)",
      'create unique index "I" on s.t ("A", (lower(b)), (p.x))',
      "CREATE INDEX i ON t ((a + 1), (l[1]), (CASE WHEN a THEN 1 END))",
    ],
    rejected: [
      "CREATE INDEX ON t (a)",
      "CREATE INDEX i ON t ()",
      "CREATE OR REPLACE INDEX i ON t (a)",
      "CREATE INDEX IF NOT EXISTS i ON t (a)",
      "CREATE INDEX i ON t USING ART (a)",
      "CREATE INDEX i ON t (a) WITH (x = 1)",
      "CREATE INDEX i ON t (a DESC)",
      "CREATE INDEX i ON t (lower(a))",
      "CREATE INDEX i ON t (a) WHERE a > 0",
      "CREATE INDEX s.i ON t (a)",
    ],
  },
  createSchema: {
    accepted: ["CREATE SCHEMA s", 'create schema if not exists "Mixed"'],
    rejected: [
      "CREATE SCHEMA",
      "CREATE OR REPLACE SCHEMA s",
      "CREATE SCHEMA a.b",
      "CREATE SCHEMA s AUTHORIZATION u",
      "CREATE TABLE t (a INTEGER)",
    ],
  },
  createTable: {
    accepted: [table, "CREATE TABLE t (a INTEGER)", "create table T (PRIMARY KEY (a), a int)"],
    rejected: [
      "CREATE TABLE t",
      "CREATE TABLE t ()",
      "CREATE TABLE t (a INTEGER,)",
      "CREATE OR REPLACE TABLE t (a INTEGER)",
      "CREATE TEMP TABLE t (a INTEGER)",
      "CREATE TEMPORARY TABLE t (a INTEGER)",
      "CREATE TABLE a.b.c (a INTEGER)",
      "CREATE TABLE t AS SELECT 1",
      "CREATE SCHEMA s",
    ],
  },
  createView: {
    accepted: [
      "CREATE VIEW v AS SELECT a FROM t",
      'create view S."V" (x, "Y") as select distinct a, b + 1 c from s.t as u where a > 0',
      "CREATE VIEW v AS SELECT a FROM t UNION ALL SELECT a FROM u ORDER BY a LIMIT 1 OFFSET 2",
    ],
    rejected: [
      "CREATE OR REPLACE VIEW v AS SELECT a FROM t",
      "CREATE TEMP VIEW v AS SELECT a FROM t",
      "CREATE SECURE VIEW v AS SELECT a FROM t",
      "CREATE VIEW IF NOT EXISTS v AS SELECT a FROM t",
      "CREATE VIEW v (x, y) AS SELECT a FROM t",
      "CREATE VIEW v AS SELECT 1",
      "CREATE VIEW a.b.c AS SELECT a FROM t",
    ],
  },
  expression: {
    accepted: ["1 + 2 * 3", "CASE WHEN a THEN [1] ELSE NULL END", "s.f['k']::INTEGER[]"],
    rejected: ["1 +", "a COLLATE nocase", "(SELECT 1)"],
  },
  "lexical.columnId": {
    accepted: ["a", '"select"', "`Back Tick`", "generated"],
    rejected: ["select", "1a", '""'],
  },
  "lexical.columnLabel": {
    accepted: ["select", "Mixed", '"a b"'],
    rejected: ["1a", "$a", '"'],
  },
  "lexical.typeFunctionName": {
    accepted: ["len", "map", '"Fn"'],
    rejected: ["select", "between", "1"],
  },
  query: {
    accepted: [
      "SELECT * FROM t",
      'select t.*, a as "A", count(*) n from s.t join u using (a) left join w on w.a = t.a group by a having count(*) > 1',
      "SELECT a FROM t CROSS JOIN u FULL OUTER JOIN v ON TRUE RIGHT JOIN w USING (a)",
      "SELECT a FROM t UNION SELECT a FROM u INTERSECT ALL SELECT a FROM v EXCEPT SELECT a FROM w",
      "SELECT a FROM t ORDER BY a DESC NULLS FIRST, b LIMIT 3",
    ],
    rejected: [
      "FROM t SELECT a",
      "SELECT 1",
      "SELECT a FROM t GROUP BY ALL",
      "SELECT a FROM t ORDER BY ALL",
      "SELECT a FROM t UNION BY NAME SELECT a FROM u",
      "SELECT * EXCLUDE (a) FROM t",
      "SELECT a FROM t QUALIFY a",
      "WITH x AS (SELECT 1) SELECT a FROM x",
      "SELECT * FROM range(3)",
      "SELECT a FROM t ASOF JOIN u ON TRUE",
      "SELECT a FROM t, u",
      "SELECT a FROM (SELECT a FROM t) x",
      "SELECT a FROM t OFFSET 1",
      "SELECT a FROM t LIMIT ALL",
      "SELECT a FROM t JOIN u",
    ],
  },
  schema: {
    accepted: [
      ...valid.map(source),
      ...refusedByServer.map(source),
      "",
      ";;",
      "CREATE SCHEMA s; CREATE TABLE s.t (a INTEGER)",
      "CREATE TABLE t (a INTEGER);",
    ],
    rejected: rejected.map(source),
  },
  statement: {
    accepted: [
      "CREATE SCHEMA s",
      "CREATE TABLE t (a INTEGER)",
      "CREATE UNIQUE INDEX i ON t (a)",
      "CREATE VIEW v AS SELECT a FROM t",
    ],
    rejected: [
      "CREATE OR REPLACE INDEX i ON t (a)",
      "CREATE VIEW v AS SELECT 1",
      "CREATE MACRO m() AS 1",
      "CREATE SEQUENCE s",
      "DROP SEQUENCE s",
      "CREATE TABLE t (a INTEGER);",
    ],
  },
  "statements.ALTER_TABLE.codec": {
    accepted: [
      'ALTER TABLE t RENAME TO "U"',
      "ALTER TABLE s.t ADD COLUMN b INTEGER NOT NULL DEFAULT 1",
      "alter table t add primary key (a, b)",
      "ALTER TABLE t ADD UNIQUE (a)",
      "ALTER TABLE t DROP COLUMN a",
      "ALTER TABLE t RENAME COLUMN a TO b",
      "ALTER TABLE t ALTER COLUMN a DROP DEFAULT",
      "ALTER TABLE t ALTER COLUMN a SET DEFAULT 1 + 1",
      "ALTER TABLE t ALTER COLUMN a SET NOT NULL",
      "ALTER TABLE t ALTER COLUMN a DROP NOT NULL",
      "ALTER TABLE t ALTER COLUMN a SET DATA TYPE STRUCT(x INTEGER)[]",
    ],
    rejected: [
      "ALTER TABLE IF EXISTS t RENAME TO u",
      "ALTER TABLE t RENAME TO s.u",
      "ALTER TABLE t RENAME a TO b",
      "ALTER TABLE t ADD b INTEGER",
      "ALTER TABLE t ADD COLUMN IF NOT EXISTS b INTEGER",
      "ALTER TABLE t ADD COLUMN s.b INTEGER",
      "ALTER TABLE t ADD CHECK (a > 0)",
      "ALTER TABLE t DROP COLUMN IF EXISTS a",
      "ALTER TABLE t DROP COLUMN a CASCADE",
      "ALTER TABLE t DROP COLUMN s.a",
      "ALTER TABLE t ALTER COLUMN a TYPE BIGINT",
      "ALTER TABLE t ALTER COLUMN a SET DATA TYPE BIGINT USING a",
      "ALTER TABLE t ADD COLUMN b INTEGER, ADD COLUMN c INTEGER",
      "ALTER VIEW v RENAME TO w",
    ],
  },
  "statements.BEGIN.codec": {
    accepted: ["BEGIN", "begin transaction", "BEGIN WORK"],
    rejected: ["BEGIN TRANSACTION READ ONLY", "COMMIT"],
  },
  "statements.COMMIT.codec": {
    accepted: ["COMMIT", "COMMIT TRANSACTION", "commit work"],
    rejected: ["ROLLBACK", "BEGIN"],
  },
  "statements.DROP_INDEX.codec": {
    accepted: ["DROP INDEX i", "DROP INDEX s.i RESTRICT"],
    rejected: ["DROP INDEX IF EXISTS i", "DROP INDEX i CASCADE", "DROP TABLE t"],
  },
  "statements.DROP_SCHEMA.codec": {
    accepted: ["DROP SCHEMA s", "DROP SCHEMA s RESTRICT"],
    rejected: ["DROP SCHEMA IF EXISTS s", "DROP SCHEMA s CASCADE", "DROP SCHEMA memory.s"],
  },
  "statements.DROP_TABLE.codec": {
    accepted: ["DROP TABLE t", 'DROP TABLE s."T" RESTRICT'],
    rejected: ["DROP TABLE IF EXISTS t", "DROP TABLE t CASCADE", "DROP TABLE a.b.c", "DROP VIEW v"],
  },
  "statements.DROP_VIEW.codec": {
    accepted: ["DROP VIEW v", "DROP VIEW s.v"],
    rejected: ["DROP VIEW IF EXISTS v", "DROP VIEW v CASCADE", "DROP TABLE t"],
  },
  "statements.INDEX.codec": {
    accepted: ["CREATE INDEX i ON t (a)", "CREATE UNIQUE INDEX i ON s.t ((a * 2))"],
    rejected: ["CREATE INDEX i ON t (a) WHERE a", "CREATE TABLE t (a INTEGER)"],
  },
  "statements.INSERT.codec": {
    accepted: [
      'INSERT INTO s.t (a, b) SELECT a, CAST(b AS BIGINT) FROM temp."__uncutsql_copy_1"',
      "insert into t (a) select u.a::VARCHAR from u",
    ],
    rejected: [
      "INSERT INTO t VALUES (1)",
      "INSERT INTO t SELECT a FROM u",
      "INSERT OR REPLACE INTO t (a) SELECT a FROM u",
      "INSERT INTO t (a) SELECT a + 1 FROM u",
      "INSERT INTO t (a) SELECT a AS b FROM u",
      "INSERT INTO t (a) SELECT v.a FROM u",
      "INSERT INTO t (a) SELECT a FROM u WHERE a > 0",
    ],
  },
  "statements.SCHEMA.codec": {
    accepted: ["CREATE SCHEMA s", "CREATE SCHEMA IF NOT EXISTS s"],
    rejected: ["CREATE OR REPLACE SCHEMA s", "CREATE TABLE t (a INTEGER)"],
  },
  "statements.SELECT.codec": {
    accepted: [
      "SELECT error('m') FROM s.t LIMIT 1",
      "select error('it''s') from t where c is not null limit 1",
    ],
    rejected: [
      "SELECT a FROM t",
      "SELECT error('m') FROM t",
      "SELECT error('m') FROM t LIMIT 2",
      "SELECT error('m') FROM t WHERE c IS NULL LIMIT 1",
    ],
  },
  "statements.TABLE.codec": {
    accepted: [
      "CREATE TABLE t (a INTEGER)",
      table,
      'CREATE TEMPORARY TABLE "__uncutsql_copy_1" AS SELECT a, CAST(b AS BIGINT) FROM main.t',
      "create temp table c as select t.a from t",
    ],
    rejected: [
      "CREATE TEMP TABLE t (a INTEGER)",
      "CREATE TABLE c AS SELECT a FROM t",
      "CREATE TEMP TABLE c AS SELECT * FROM t",
      "CREATE TEMP TABLE c AS SELECT lower(a) FROM t",
      "CREATE TEMP TABLE c AS SELECT TRY_CAST(a AS INTEGER) FROM t",
      "CREATE TEMP TABLE c AS SELECT a FROM t, u",
      "CREATE SCHEMA s",
    ],
  },
  "statements.VIEW.codec": {
    accepted: ["CREATE VIEW v AS SELECT a FROM t", "CREATE VIEW s.v (x) AS SELECT * FROM t"],
    rejected: ["CREATE OR REPLACE VIEW v AS SELECT a FROM t", "CREATE TABLE t (a INTEGER)"],
  },
  "tableConstraints.Check": {
    accepted: ["CHECK (a > 0)", "check (a in (1, 2) or b)"],
    rejected: ["CHECK", "CHECK a", "CHECK ()"],
  },
  "tableConstraints.ForeignKey": {
    accepted: [
      "FOREIGN KEY (a) REFERENCES p",
      "FOREIGN KEY (a, b) REFERENCES s.p (x, y)",
      'foreign key ("A") references "P" ("Id")',
    ],
    rejected: [
      "FOREIGN KEY a REFERENCES p",
      "FOREIGN KEY (a)",
      "FOREIGN KEY (a) REFERENCES p ()",
      "FOREIGN KEY (a) REFERENCES a.b.c",
    ],
  },
  "tableConstraints.PrimaryKey": {
    accepted: ["PRIMARY KEY (a)", 'PRIMARY KEY (a, "B")'],
    rejected: ["PRIMARY KEY", "PRIMARY KEY ()", "PRIMARY KEY pk (a)"],
  },
  "tableConstraints.Unique": {
    accepted: ["UNIQUE (a)", "unique (a, b)"],
    rejected: ["UNIQUE", "UNIQUE ()", "UNIQUE u (a)"],
  },
  tableElement: {
    accepted: ["a INTEGER", "PRIMARY KEY (a)", "FOREIGN KEY (a) REFERENCES p (id)"],
    rejected: [
      "CONSTRAINT pk PRIMARY KEY (a)",
      "FOREIGN KEY (a) REFERENCES p (id) ON DELETE RESTRICT",
      "FOREIGN KEY (a) REFERENCES p (id) ON UPDATE NO ACTION",
      "UNIQUE (a) DEFERRABLE",
      "PRIMARY KEY (a) INITIALLY DEFERRED",
    ],
  },
  typeName: {
    accepted: ["INTEGER", "int[3][]", "STRUCT(a MAP(VARCHAR, UNION(n INT, s TEXT)))", "ENUM('a')"],
    rejected: ["VARCHAR(10)", "LIST(INTEGER)", "JSON", "GEOMETRY"],
  },
};

// ---------------------------------------------------------------------------
// Every rule has fixtures; round trip, formatting and JSON restoration.

// The lexicon is data; trivia surrounds every rule. The `schema` fixture holds every fixture file.
grammarConformance("DuckDB", grammar, duckdbCorpus, { data: ["lexicon"], trivia });

test("rejected fixtures fail; out-of-scope ones with a committed error naming no extension", () => {
  const rule = textRule(schema);
  for (const directory of directories) {
    assert.ok(filesOf(directory).length >= 8, directory);
  }
  // Fixtures only the server refuses parse and map to the model (P10).
  assert.ok(refusedByServer.length >= 4);
  for (const file of refusedByServer) {
    assert.ok(
      Result.isSuccess(
        run(
          Effect.result(toDatabaseSchema(run(rule.decode(source(file))) as readonly Statement[])),
        ),
      ),
      file,
    );
  }
  for (const file of rejected) {
    const result = run(Effect.result(rule.decode(source(file))));
    assert.ok(Result.isFailure(result), `${file} is accepted`);
    if (file.startsWith("rejected/out-of-scope/")) {
      const failure: unknown = result.failure;
      assert.ok(failure instanceof ParseError && failure.committed, file);
      assert.doesNotMatch(failure.message, /extension/i, file);
    }
  }
});

test("every valid fixture formats to a fixed point", () => {
  const rule = textRule(schema);
  for (const file of valid) {
    const once = run(rule.encode(run(rule.decode(source(file)))));
    const twice = run(rule.encode(run(rule.decode(once))));
    assert.equal(twice, once, file);
  }
});

// ---------------------------------------------------------------------------
// Model conformance over the valid fixtures, with the exported dialect record (ADR 0014
// Decision 6).

modelConformance("DuckDB", { dialect, fromDatabaseSchema, schemas });

/** Fixtures the static replay cannot read yet, with the slice of ADR 0036 expected to fix each. */
const notReplayableYet: Readonly<Record<string, string>> = {};

replayConformance(
  "DuckDB",
  { dialect, differences, equivalences, fromDatabaseSchema, schemas },
  notReplayableYet,
);

// ---------------------------------------------------------------------------
// Independence.

test("two grammar instances are independent, frozen and leave shared state untouched", () => {
  const first = duckdbGrammar();
  const second = duckdbGrammar();
  assertIndependent({ default: grammar, first, second }, [
    "schema",
    "statement",
    "createIndex",
    "createSchema",
    "createTable",
    "createView",
    "query",
    "columnAttribute",
    "columnAttributes",
    "columnDefinition",
    "tableConstraints",
    "tableElement",
    "statements",
    "expression",
    "typeName",
    "lexical",
    "lexicon",
  ]);
  const left = textRule(first.schema);
  const right = textRule(second.schema);
  // Interleave parses and formats across instances, in both orders.
  for (const [reader, writer] of [
    [left, right],
    [right, left],
  ] as const) {
    for (const file of valid) {
      const value = run(reader.decode(source(file)));
      const formatted = run(writer.encode(value));
      assert.equal(formatted, isolation.corpus.get(file), file);
      assert.deepEqual(run(writer.decode(formatted)), run(reader.decode(formatted)), file);
    }
  }
  // Each instance formats the whole corpus byte-identically to the snapshot.
  for (const rule of [left, right]) {
    const outputs = formatCorpus(rule);
    assert.deepEqual([...outputs.keys()], [...isolation.corpus.keys()]);
    for (const [file, output] of isolation.corpus) {
      assert.equal(outputs.get(file), output, file);
    }
  }
  isolation.assertUnchanged();
  assert.ok(isolation.corpus.size >= 30, `corpus size ${isolation.corpus.size}`);
});
