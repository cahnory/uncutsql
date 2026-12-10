// The differential parser check of ADR 0017 (slice 2): every input that SQLite's parser tests
// accept — the rule corpus `sqliteCorpus` and the fixture files of `libs/sqlite/tests/fixtures` —
// is wrapped into an executable statement and run on node:sqlite and on libSQL. Where SQLite runs
// it and libSQL refuses it, the libSQL grammar must refuse it too (Decision 3); and the libSQL
// grammar refuses nothing that SQLite's grammar reads unless libSQL refuses to run it.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import { grammar as sqliteGrammar } from "@uncutsql/sqlite";
import type { SqliteGrammar } from "@uncutsql/sqlite";
import { schemas, sqliteCorpus } from "@uncutsql/sqlite/conformance";
import { trivia } from "@uncutsql/sqlite/tokens";

import { grammar as libsqlGrammar } from "../../src/index.ts";
import { nativeEngine } from "./engine.ts";
import type { LibsqlDatabase } from "./engine.ts";

const engine = nativeEngine();

// ---------------------------------------------------------------------------
// Inputs.

type Wrap = (input: string) => string;

const statement: Wrap = (input) => input;
const select = (template: (input: string) => string): Wrap => template;
const column: Wrap = (input) => `CREATE TABLE "x" ("a", "b", "c", "v" INTEGER ${input})`;
const typeName: Wrap = (input) => `CREATE TABLE "x" ("a" ${input})`;
const tableConstraint: Wrap = (input) => `CREATE TABLE "x" ("a", "b", ${input})`;
const indexedColumn: Wrap = (input) => `CREATE INDEX "ix" ON "t" (${input})`;
const fromSource: Wrap = (input) => `SELECT * FROM ${input}`;
const overWindow: Wrap = (input) =>
  `SELECT sum(a) OVER ${input} FROM t WINDOW ${input} AS (ORDER BY a)`;

/** How each rule of `sqliteCorpus` becomes an executable statement. */
const ruleWrappers: Readonly<Record<string, Wrap>> = {
  columnConstraint: column,
  "columnConstraints.Check": column,
  "columnConstraints.Collate": column,
  "columnConstraints.Default": column,
  "columnConstraints.Generated": column,
  "columnConstraints.NotNull": column,
  "columnConstraints.PrimaryKey": column,
  "columnConstraints.References": column,
  "columnConstraints.Unique": column,
  columnDefinition: (input) => `CREATE TABLE "x" (${input})`,
  createTable: statement,
  createTableBodyGrammar: statement,
  createTableGrammar: statement,
  createTableStatement: statement,
  createTableStatementBodyGrammar: statement,
  createTableStatementGrammar: statement,
  expression: select((input) => `SELECT ${input} FROM t`),
  from: fromSource,
  "lexical.aliases.resultAlias": select((input) => `SELECT 1 ${input}`),
  "lexical.aliases.sourceAlias": select((input) => `SELECT 1 FROM t ${input}`),
  "lexical.constraintLabels.constraintLabel": (input) => `CREATE TABLE "x" ("a" ${input} NOT NULL)`,
  "lexical.createHeaders.TABLE": (input) => `${input} ("a")`,
  "lexical.createHeaders.TRIGGER": (input) => `${input} AFTER INSERT ON "t" BEGIN SELECT 1; END`,
  "lexical.createHeaders.VIEW": (input) => `${input} AS SELECT 1`,
  "lexical.foreignKeyClause": (input) => `CREATE TABLE "x" ("a", "b" ${input})`,
  "lexical.foreignKeyOption": (input) => `CREATE TABLE "x" ("a" REFERENCES "u" ${input})`,
  "lexical.indexedColumn": indexedColumn,
  "lexical.indexHint": select((input) => `SELECT 1 FROM t ${input}`),
  "lexical.names.bareName": (input) => `PRAGMA ${input}`,
  "lexical.names.collationName": select((input) => `SELECT 'a' COLLATE ${input}`),
  "lexical.names.databaseName": (input) => `ATTACH ':memory:' AS ${input}`,
  "lexical.names.functionName": select((input) => `SELECT ${input}(1)`),
  "lexical.names.identifier": select((input) => `SELECT 1 AS ${input}`),
  "lexical.names.nameIdentifier": (input) => `CREATE TABLE ${input} ("a")`,
  "lexical.names.pragmaValueName": (input) => `PRAGMA user_version=${input}`,
  "lexical.names.qualifierName": select((input) => `SELECT ${input}.a FROM t AS ${input}`),
  "lexical.names.tableKeyColumnName": (input) =>
    `CREATE TABLE "x" (${input}, PRIMARY KEY (${input}))`,
  "lexical.names.typeWordName": typeName,
  "lexical.tableReference": fromSource,
  "lexical.typeNames.cast": select((input) => `SELECT CAST(1 AS ${input})`),
  "lexical.typeNames.columnDeclaration": typeName,
  "lexical.windowNames.baseWindowName": select(
    (input) =>
      `SELECT sum(a) OVER (${input} ORDER BY a) FROM t WINDOW ${input} AS (PARTITION BY b)`,
  ),
  "lexical.windowNames.windowLookaheadName": overWindow,
  "lexical.windowNames.windowName": select(
    (input) => `SELECT sum(a) OVER (ORDER BY a) FROM t WINDOW w0 AS (), ${input} AS (ORDER BY a)`,
  ),
  "lexical.windowNames.windowNameAfterKeyword": overWindow,
  "queries.cte": statement,
  "queries.from-subquery": statement,
  "queries.result": statement,
  "queries.schema": statement,
  query: statement,
  schema: statement,
  schemaGrammar: statement,
  "statements.ALTER.codec": statement,
  "statements.ANALYZE.codec": statement,
  "statements.ATTACH.codec": statement,
  "statements.BEGIN.codec": statement,
  "statements.COMMIT.codec": (input) => `BEGIN; ${input}`,
  "statements.DELETE.codec": statement,
  "statements.DETACH.codec": (input) => `ATTACH ':memory:' AS x; ${input}`,
  "statements.DROP.codec": statement,
  "statements.END.codec": (input) => `BEGIN; ${input}`,
  "statements.EXPLAIN.codec": statement,
  "statements.INDEX.codec": statement,
  "statements.INSERT.codec": statement,
  "statements.PRAGMA.codec": statement,
  "statements.REINDEX.codec": statement,
  "statements.RELEASE.codec": (input) => `SAVEPOINT sp; ${input}`,
  "statements.REPLACE.codec": statement,
  "statements.ROLLBACK.codec": (input) => `SAVEPOINT sp; ${input}`,
  "statements.SAVEPOINT.codec": statement,
  "statements.SELECT.codec": statement,
  "statements.TABLE.codec": statement,
  "statements.TRIGGER.codec": statement,
  "statements.UPDATE.codec": statement,
  "statements.VACUUM.codec": statement,
  "statements.VALUES.codec": statement,
  "statements.VIEW.codec": statement,
  "statements.VIRTUAL.codec": statement,
  "statements.WITH.codec": statement,
  tableConstraint,
  "tableConstraints.Check": tableConstraint,
  "tableConstraints.ForeignKey": tableConstraint,
  "tableConstraints.PrimaryKey": tableConstraint,
  "tableConstraints.Unique": tableConstraint,
  tableDefinition: (input) => `CREATE TABLE "x" ${input}`,
};

/** How the fragments of each `fixtures/previous` group become executable statements. */
const previousWrappers: Readonly<Record<string, Wrap>> = {
  "column-constraint": column,
  "create-table-as": statement,
  "create-table-statement": statement,
  "filter-clause": (input) => `SELECT count(*) ${input} FROM t`,
  "frame-spec": (input) => `SELECT sum(a) OVER (ORDER BY a ${input}) FROM t`,
  "indexed-column": indexedColumn,
  "join-clause": fromSource,
  "join-constraint": (input) => `SELECT * FROM t JOIN u ${input}`,
  "join-operator": (input) => `SELECT * FROM t ${input} u`,
  "ordering-term": (input) => `SELECT a FROM t ORDER BY ${input}`,
  "over-clause": (input) => `SELECT sum(a) ${input} FROM t WINDOW w AS (ORDER BY a)`,
  "raise-function": (input) => `CREATE TRIGGER "g" BEFORE INSERT ON "t" BEGIN SELECT ${input}; END`,
  "select-core": statement,
  "select-statement": statement,
  "select-values": statement,
  "table-options": (input) => `CREATE TABLE "x" ("a" INTEGER PRIMARY KEY) ${input}`,
  "table-or-subquery": fromSource,
  "table-reference": fromSource,
  "type-name": typeName,
};

interface Input {
  /** Whether SQLite's grammar must read `sql`: false for fixtures it may refuse. */
  readonly required: boolean;
  readonly source: string;
  readonly sql: string;
}

const fixtures = new URL("../../../sqlite/tests/fixtures/", import.meta.url);
const read = (pattern: string): ReadonlyArray<readonly [string, string]> =>
  globSync(pattern, { cwd: fixtures })
    .toSorted()
    .map((file) => [file, readFileSync(new URL(file, fixtures), "utf8").trim()] as const);

const unwrapped = Object.keys(sqliteCorpus).filter((rule) => ruleWrappers[rule] === undefined);

const inputs: readonly Input[] = [
  ...Object.entries(sqliteCorpus).flatMap(([rule, { accepted }]) =>
    accepted.map((input) => ({
      required: true,
      source: `sqliteCorpus ${rule}: ${input}`,
      sql: (ruleWrappers[rule] ?? statement)(input),
    })),
  ),
  ...schemas.map(({ file, text }) => ({ required: true, source: file, sql: text })),
  ...read("create-table/valid/*.sql").map(([file, text]) => ({
    required: true,
    source: file,
    sql: text,
  })),
  ...read("expression/0{2,6,7}_*.sql").map(([file, text]) => ({
    required: true,
    source: file,
    sql: `SELECT ${text} FROM t`,
  })),
  ...read("previous/*/{valid,edge}/*.sql").map(([file, text]) => {
    const group = file.split("/")[1] ?? "";
    return { required: false, source: file, sql: (previousWrappers[group] ?? statement)(text) };
  }),
  ...read("previous/{create-table-as,select-values}/*.sql").map(([file, text]) => ({
    required: false,
    source: file,
    sql: text,
  })),
];

// ---------------------------------------------------------------------------
// Grammars and engines.

const isQuery = (sql: string): boolean => /^\s*(SELECT|WITH|VALUES)\b/i.test(sql);
const terminated = (sql: string): string => (/;\s*$/.test(sql) ? sql : `${sql};`);

const succeeds = <A, E>(effect: Effect.Effect<A, E>): boolean =>
  Result.isSuccess(Effect.runSync(Effect.result(effect)));

/** Whether `grammar` reads `sql`: a query document, or a schema of statements. */
const reads = <
  G extends Pick<SqliteGrammar, "queries"> & {
    readonly schema: { readonly decode: (source: string) => Effect.Effect<unknown, unknown> };
  },
>(
  grammar: G,
  sql: string,
): boolean =>
  (isQuery(sql) && succeeds(document(grammar.queries.result, trivia).decode(sql))) ||
  succeeds(grammar.schema.decode(terminated(sql)));
const sqliteReads = (sql: string) => reads(sqliteGrammar, sql);
const libsqlReads = (sql: string) => reads(libsqlGrammar, sql);

/** The tables, columns and index that wrapped fragments refer to. */
const context = `
CREATE TABLE t (id INTEGER PRIMARY KEY, a, b, c, d, e, n, x, y);
CREATE TABLE u (id INTEGER PRIMARY KEY, a, b, x, y);
CREATE TABLE v (id INTEGER PRIMARY KEY, a, b);
CREATE TABLE log (a);
CREATE INDEX idx ON t (a);`;

interface Connection {
  readonly close: () => void;
  readonly exec: (sql: string) => void;
}

/**
 * `"ok"` when `sql` runs on a fresh database with the context or, failing that, on an empty one
 * (for statements that create the context's names); the last error otherwise.
 */
const outcome = (open: () => Connection, sql: string): string => {
  let message = "";
  for (const setup of [context, ""]) {
    const connection = open();
    try {
      connection.exec(setup);
      connection.exec(sql);
      return "ok";
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    } finally {
      connection.close();
    }
  }
  return message;
};

const openNode = (): Connection => new DatabaseSync(":memory:");

// ---------------------------------------------------------------------------
// The check.

/**
 * The accepted SQLite inputs that libSQL refuses, with the reason: each must be refused by the
 * libSQL grammar (Decision 3). Empty: no accepted input of SQLite's parser tests uses a form that
 * SQLite added after 3.45.1.
 */
const expectedDivergences: ReadonlyMap<string, string> = new Map();

test("every rule of sqliteCorpus has a wrapper", () => {
  assert.deepEqual(unwrapped, []);
});

test(
  "SQLite's accepted parser inputs run on libSQL, or the libSQL grammar refuses them",
  { skip: engine.skip },
  async (context: TestContext) => {
    const Database = await engine.bindings();
    const openLibsql = (): Connection => {
      const database: LibsqlDatabase = new Database(":memory:");
      return { close: () => database.close(), exec: (sql) => void database.exec(sql) };
    };
    const counts = { bothRefuse: 0, bothRun: 0, onlyLibsqlRuns: 0, read: 0, unread: 0 };
    const problems: string[] = [];
    const divergences = new Map<string, string>();
    for (const { required, source, sql } of inputs) {
      if (!sqliteReads(sql)) {
        if (required) {
          problems.push(`${source}: SQLite's grammar does not read the wrapped input ${sql}`);
        }
        counts.unread += 1;
        continue;
      }
      counts.read += 1;
      const node = outcome(openNode, sql);
      const libsql = outcome(openLibsql, sql);
      const libsqlRead = libsqlReads(sql);
      if (node === "ok" && libsql !== "ok") {
        divergences.set(sql, libsql);
        if (libsqlRead) {
          problems.push(`${source}: unhandled divergence, libSQL refuses ${sql}: ${libsql}`);
        }
      } else if (!libsqlRead && libsql === "ok") {
        problems.push(`${source}: the libSQL grammar refuses ${sql}, which libSQL runs`);
      }
      if (node === "ok" && libsql === "ok") {
        counts.bothRun += 1;
      } else if (node !== "ok" && libsql !== "ok") {
        counts.bothRefuse += 1;
      } else if (libsql === "ok") {
        counts.onlyLibsqlRuns += 1;
      }
    }
    context.diagnostic(JSON.stringify({ ...counts, divergences: divergences.size }));
    assert.deepEqual(problems, []);
    assert.deepEqual([...divergences.keys()], [...expectedDivergences.keys()]);
    assert.ok(counts.bothRun >= 300, JSON.stringify(counts));
  },
);
