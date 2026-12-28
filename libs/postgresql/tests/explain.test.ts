// `EXPLAIN` (ADR 0075 Decision 10.1 to 10.3): its forms and options, what replay checks of the
// statement and that nothing happens without `ANALYZE`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { definitions, referenceAt } from "@uncutsql/core";
import type { SchemaDiffError } from "@uncutsql/core";

import { dialect, languageService } from "../src/index.ts";
import { accepted, missingTable, refusals, setup } from "./explain-forms.ts";

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));

const print = (sql: string) =>
  Effect.runSync(Effect.flatMap(dialect.parse(sql), dialect.format)).trim();

const parseError = (sql: string) => Effect.runSync(Effect.flip(dialect.parse(sql))).message;

const schemaOf = (sql: string) => Effect.runSync(dialect.toDatabaseSchema(parse(sql)));

const flowsOf = (sql: string) => Effect.runSync(dialect.toDataFlow!(parse(sql)));

/** The diagnostics of `sql`, after the setup. */
const diagnostics = (sql: string) => {
  const error = Effect.runSync(
    Effect.flip(dialect.toDatabaseSchema(parse(`${setup}${sql}`))),
  ) as SchemaDiffError;
  return error.diagnostics.map(({ code, message }) => ({ code, message }));
};

const codes = (sql: string) => diagnostics(sql).map(({ code }) => code);

test("EXPLAIN prints its options in parentheses, in one order", () => {
  for (const [written, printed] of [
    ["explain select 1", "EXPLAIN SELECT 1"],
    ["EXPLAIN ANALYZE SELECT 1", "EXPLAIN (ANALYZE) SELECT 1"],
    ["EXPLAIN ANALYSE VERBOSE SELECT 1", "EXPLAIN (ANALYZE, VERBOSE) SELECT 1"],
    ["EXPLAIN VERBOSE SELECT 1", "EXPLAIN (VERBOSE) SELECT 1"],
    ["EXPLAIN (ANALYSE off, VERBOSE 1) SELECT 1", "EXPLAIN (ANALYZE false, VERBOSE) SELECT 1"],
    [
      "EXPLAIN (format json, memory, summary, timing, wal, serialize, buffers, generic_plan, settings, costs 'on') SELECT 1",
      "EXPLAIN (COSTS, SETTINGS, GENERIC_PLAN, BUFFERS, SERIALIZE TEXT, WAL, TIMING, SUMMARY, MEMORY, FORMAT JSON) SELECT 1",
    ],
    [
      "EXPLAIN (SERIALIZE off, FORMAT xml) SELECT 1",
      "EXPLAIN (SERIALIZE NONE, FORMAT XML) SELECT 1",
    ],
    ["EXPLAIN (SERIALIZE binary) SELECT 1", "EXPLAIN (SERIALIZE BINARY) SELECT 1"],
    ["EXPLAIN (ANALYZE, ANALYZE false) SELECT 1", "EXPLAIN (ANALYZE false) SELECT 1"],
    ["EXPLAIN (SELECT 1)", "EXPLAIN SELECT 1"],
    ["EXPLAIN (COSTS off) (VALUES (1))", "EXPLAIN (COSTS false) VALUES (1)"],
    ["EXPLAIN ANALYZE (SELECT 1)", "EXPLAIN (ANALYZE) SELECT 1"],
    [
      "EXPLAIN (SELECT 1) UNION (SELECT 2) ORDER BY 1",
      "EXPLAIN SELECT 1 UNION SELECT 2 ORDER BY 1",
    ],
  ] as const) {
    assert.equal(print(written), `${printed};`, written);
    assert.deepEqual(parse(printed), parse(written), written);
  }
});

test("every EXPLAIN form round trips", () => {
  for (const sql of [
    ...accepted,
    "EXPLAIN DECLARE c CURSOR FOR SELECT 1",
    "EXPLAIN CREATE TEMP TABLE x AS SELECT 1",
    "EXPLAIN CREATE UNLOGGED TABLE x AS SELECT 1 WITH NO DATA",
    "EXPLAIN CREATE MATERIALIZED VIEW x AS SELECT 1 WITH NO DATA",
    "EXPLAIN WITH x AS (SELECT 1) DELETE FROM t",
    "EXPLAIN REFRESH MATERIALIZED VIEW m WITH NO DATA",
  ]) {
    const ast = parse(sql);
    assert.equal(ast[0]!._tag, "Explain", sql);
    assert.deepEqual(parse(print(sql)), ast, sql);
  }
  assert.deepEqual(parse("EXPLAIN EXECUTE q(1)"), [
    {
      _tag: "Explain",
      statement: {
        _tag: "Execute",
        arguments: [{ _tag: "NumericLiteral", value: "1" }],
        name: "q",
      },
    },
  ]);
});

test("EXPLAIN options and statements PostgreSQL does not take are refused at parse", () => {
  for (const [sql, message] of [
    ["EXPLAIN (nothing) SELECT 1", /unrecognized EXPLAIN option "nothing"/],
    ["EXPLAIN (values, costs) SELECT 1", /unrecognized EXPLAIN option "values"/],
    ['EXPLAIN ("ANALYZE") SELECT 1', /unrecognized EXPLAIN option "ANALYZE"/],
    ["EXPLAIN (ANALYZE maybe) SELECT 1", /analyze requires a Boolean value/],
    ["EXPLAIN (ANALYZE 2) SELECT 1", /analyze requires a Boolean value/],
    ["EXPLAIN (FORMAT) SELECT 1", /format requires a parameter/],
    ["EXPLAIN (FORMAT csv) SELECT 1", /unrecognized value for EXPLAIN option "format": "csv"/],
    ["EXPLAIN (FORMAT 'JSON') SELECT 1", /option "format": "JSON"/],
    ["EXPLAIN (SERIALIZE true) SELECT 1", /option "serialize": "true"/],
    ["EXPLAIN () SELECT 1", /./],
    ["EXPLAIN VERBOSE ANALYZE SELECT 1", /./],
    ["EXPLAIN ANALYZE (VERBOSE) SELECT 1", /./],
    ["EXPLAIN VACUUM", /./],
    ["EXPLAIN EXPLAIN SELECT 1", /./],
    ["EXPLAIN PREPARE p AS SELECT 1", /./],
    ["EXPLAIN CREATE VIEW v AS SELECT 1", /./],
    ["EXPLAIN CREATE TABLE v (a integer)", /./],
    ["EXPLAIN TRUNCATE t", /./],
  ] as const) {
    assert.match(parseError(sql), message, sql);
  }
});

test("EXPLAIN without ANALYZE accepts what PostgreSQL plans, and gives no effect", () => {
  const before = schemaOf(setup);
  for (const sql of accepted) {
    assert.deepEqual(schemaOf(`${setup}${sql}`), before, sql);
    const flow = flowsOf(`${setup}${sql}`).at(-1)!;
    assert.ok(flow._tag === "StructureFlow", sql);
    assert.deepEqual(flow.steps, [], sql);
    assert.equal(flow.costs, undefined, sql);
  }
});

test("EXPLAIN reports no data statement, and opens no cursor", () => {
  const told: string[] = [];
  Effect.runSync(
    dialect.toDatabaseSchema(parse(`${setup}EXPLAIN DELETE FROM t`), "after", {
      onDataStatement: ({ print: written }) => void told.push(written),
    }),
  );
  assert.deepEqual(told, []);
  assert.deepEqual(codes("BEGIN; EXPLAIN DECLARE c CURSOR FOR SELECT a FROM t; FETCH c; COMMIT"), [
    "UndeclaredCursor",
  ]);
  // The name of an open cursor is not looked up.
  schemaOf("BEGIN; DECLARE c CURSOR FOR SELECT 1; EXPLAIN DECLARE c CURSOR FOR SELECT 2; COMMIT");
});

test("EXPLAIN is refused as PostgreSQL refuses it", () => {
  for (const { code, message, sql } of refusals) {
    const found = diagnostics(sql);
    assert.deepEqual(
      found.map((item) => item.code),
      [code],
      `${sql}: ${found[0]?.message}`,
    );
    assert.ok(found[0]!.message.includes(message), `${sql}: ${found[0]!.message}`);
  }
});

test("the arguments of EXPLAIN EXECUTE run", () => {
  const fn = `${setup}CREATE FUNCTION f() RETURNS integer LANGUAGE sql AS 'DELETE FROM t RETURNING 1';\n`;
  for (const sql of ["EXPLAIN EXECUTE q(f())", "EXPLAIN CREATE TABLE x AS EXECUTE q(f())"]) {
    const flow = flowsOf(`${fn}${sql}`).at(-1)!;
    assert.ok(flow._tag === "DataFlow", sql);
    assert.equal(flow.sideWrites, "every table", sql);
  }
  // A call in the explained statement does not run.
  assert.equal(flowsOf(`${fn}EXPLAIN SELECT f()`).at(-1)!._tag, "StructureFlow");
  assert.deepEqual(codes("EXPLAIN EXECUTE q((SELECT 1))"), ["IncompatibleChange"]);
});

test("EXPLAIN EXECUTE checks the prepared query again, as CREATE TABLE AS EXECUTE does", () => {
  for (const sql of ["EXPLAIN EXECUTE g", "EXPLAIN CREATE TABLE x AS EXECUTE g"]) {
    assert.deepEqual(codes(`${missingTable}${sql}`), ["UndeclaredTable"], sql);
  }
});

test("EXPLAIN counts as a query, and follows the transaction rules", () => {
  assert.deepEqual(codes("BEGIN; EXPLAIN SELECT 1; SET TRANSACTION ISOLATION LEVEL SERIALIZABLE"), [
    "InTransactionBlock",
  ]);
  assert.deepEqual(codes("BEGIN; SELECT 1; COMMIT; EXPLAIN SELECT 1"), ["StatementAfterCommit"]);
  assert.deepEqual(
    codes("BEGIN; EXPLAIN CREATE TEMP TABLE x AS SELECT 1; PREPARE TRANSACTION 'x'"),
    ["IncompatibleChange"],
  );
  schemaOf(`${setup}BEGIN READ ONLY; EXPLAIN INSERT INTO t VALUES (1); COMMIT`);
});

test("EXPLAIN reads names on the search path and labels added in the transaction", () => {
  schemaOf(
    "CREATE SCHEMA s; CREATE TABLE s.t (a integer); SET search_path = s; EXPLAIN SELECT a FROM t; EXPLAIN CREATE TABLE x AS SELECT 1",
  );
  assert.deepEqual(
    codes(
      "CREATE SCHEMA s; CREATE TABLE s.t (a integer); SET search_path = s; EXPLAIN CREATE TABLE t AS SELECT 1",
    ),
    ["RelationNameCollision"],
  );
  assert.deepEqual(
    codes(
      "CREATE TYPE e AS ENUM ('a'); CREATE TABLE x (c e); BEGIN; ALTER TYPE e ADD VALUE 'b'; EXPLAIN INSERT INTO x VALUES ('b'); COMMIT",
    ),
    ["NewEnumValueUsed"],
  );
});

/** Declarations for the statements `EXPLAIN ANALYZE` runs: a routine that writes among them. */
const written = `${setup}CREATE TABLE src (a integer, b text);
CREATE FUNCTION f() RETURNS integer LANGUAGE sql AS 'DELETE FROM t RETURNING 1';
`;

test("EXPLAIN ANALYZE has the effect of its statement written in place", () => {
  for (const statement of [
    "INSERT INTO t VALUES (2, 'x')",
    "UPDATE t SET b = 'x' WHERE a = 1",
    "DELETE FROM t WHERE a = 1",
    "MERGE INTO t USING src ON t.a = src.a WHEN MATCHED THEN UPDATE SET b = src.b WHEN NOT MATCHED THEN INSERT VALUES (src.a, src.b)",
    "SELECT f()",
    "EXECUTE q(1)",
    "EXECUTE w",
    "CREATE TABLE x AS SELECT a, b FROM t",
    "SELECT a INTO x FROM t",
    "CREATE TABLE x AS EXECUTE q(f())",
    "CREATE MATERIALIZED VIEW x AS SELECT a FROM t",
  ]) {
    const inPlace = `${written}BEGIN;\n${statement};\nCOMMIT`;
    const explained = `${written}BEGIN;\nEXPLAIN ANALYZE ${statement};\nCOMMIT`;
    assert.deepEqual(schemaOf(explained), schemaOf(inPlace), statement);
    assert.deepEqual(flowsOf(explained), flowsOf(inPlace), statement);
  }
});

test("EXPLAIN ANALYZE DECLARE runs the query and opens no cursor", () => {
  const query = "SELECT f() FROM t";
  assert.deepEqual(
    flowsOf(`${written}EXPLAIN ANALYZE DECLARE c CURSOR FOR ${query}`),
    flowsOf(`${written}${query}`),
  );
  assert.deepEqual(codes("BEGIN; EXPLAIN ANALYZE DECLARE c CURSOR FOR SELECT a FROM t; FETCH c"), [
    "UndeclaredCursor",
  ]);
  // The name of an open cursor is not looked up.
  schemaOf("BEGIN; DECLARE c CURSOR FOR SELECT 1; EXPLAIN ANALYZE DECLARE c CURSOR FOR SELECT 2");
  // The options are checked after the query.
  assert.deepEqual(
    diagnostics("EXPLAIN ANALYZE DECLARE c SCROLL CURSOR FOR SELECT a FROM t FOR UPDATE"),
    [
      {
        code: "IncompatibleChange",
        message: "DECLARE c: DECLARE SCROLL CURSOR ... FOR UPDATE is not supported",
      },
    ],
  );
  assert.deepEqual(
    codes("EXPLAIN ANALYZE DECLARE c CURSOR WITH HOLD FOR SELECT nope FROM t FOR UPDATE"),
    ["UndeclaredColumn"],
  );
});

test("EXPLAIN ANALYZE follows PostgreSQL where it differs from the statement in place", () => {
  // Only what the executor checks: a relation is created in a read-only transaction.
  for (const statement of [
    "CREATE TABLE x AS SELECT 1 AS a",
    "SELECT 1 AS a INTO x",
    "CREATE MATERIALIZED VIEW x AS SELECT 1 AS a",
  ]) {
    schemaOf(`BEGIN READ ONLY; EXPLAIN ANALYZE ${statement}; COMMIT`);
    assert.deepEqual(codes(`BEGIN READ ONLY; ${statement}; COMMIT`), ["ReadOnlyTransaction"]);
  }
  for (const statement of [
    "INSERT INTO t VALUES (2)",
    "SELECT a FROM t FOR UPDATE",
    "CREATE TABLE x AS SELECT a FROM t FOR UPDATE",
  ]) {
    assert.deepEqual(codes(`BEGIN READ ONLY; EXPLAIN ANALYZE ${statement}; COMMIT`), [
      "ReadOnlyTransaction",
    ]);
  }
  // The settings of a materialized view's query stay.
  const path = "CREATE SCHEMA s; CREATE TABLE s.st (a integer);\n";
  const view = "CREATE MATERIALIZED VIEW x AS SELECT set_config('search_path', 's', false)";
  schemaOf(`${path}EXPLAIN ANALYZE ${view}; SELECT a FROM st`);
  const inPlace = Effect.runSync(
    Effect.flip(dialect.toDatabaseSchema(parse(`${path}${view}; SELECT a FROM st`))),
  ) as SchemaDiffError;
  assert.deepEqual(
    inPlace.diagnostics.map(({ code }) => code),
    ["UndeclaredTable"],
  );
  schemaOf(`${path}EXPLAIN ANALYZE SELECT set_config('search_path', 's', false); SELECT a FROM st`);
});

test("EXPLAIN ANALYZE is refused as its statement is, after its options", () => {
  assert.deepEqual(codes("EXPLAIN ANALYZE EXECUTE nope"), ["UndeclaredPreparedStatement"]);
  assert.deepEqual(codes("EXPLAIN ANALYZE CREATE TABLE x AS EXECUTE w"), ["WrongObjectKind"]);
  assert.deepEqual(codes("EXPLAIN ANALYZE CREATE TABLE t AS SELECT 1"), ["RelationNameCollision"]);
  assert.deepEqual(codes("EXPLAIN (ANALYZE, GENERIC_PLAN) SELECT 1"), ["IncompatibleChange"]);
  assert.deepEqual(codes("EXPLAIN (ANALYZE, GENERIC_PLAN) SELECT nope FROM t"), [
    "UndeclaredColumn",
  ]);
  assert.deepEqual(codes("EXPLAIN ANALYZE SELECT $1"), ["IncompatibleChange"]);
  // Nothing runs.
  const before = schemaOf(setup);
  assert.deepEqual(schemaOf(`${setup}EXPLAIN ANALYZE REFRESH MATERIALIZED VIEW m`), before);
  assert.deepEqual(
    schemaOf(`${setup}BEGIN; EXPLAIN ANALYZE CREATE TABLE x AS SELECT 1; ROLLBACK`),
    before,
  );
});

test("the editor declares what EXPLAIN ANALYZE creates", () => {
  const head = "CREATE TABLE tbl (x int);\n";
  for (const statement of [
    "CREATE TABLE c AS SELECT x FROM tbl",
    "CREATE MATERIALIZED VIEW c AS SELECT x FROM tbl",
  ]) {
    const analysis = languageService.analyze(`${head}EXPLAIN ANALYZE ${statement};`);
    const inPlace = languageService.analyze(`${head}${statement};`);
    assert.deepEqual(analysis.diagnostics, [], statement);
    assert.deepEqual(
      analysis.declarations.map(({ key }) => key),
      inPlace.declarations.map(({ key }) => key),
      statement,
    );
  }
});

test("the editor reads the names of the explained statement, and declares nothing", () => {
  const head = "CREATE TABLE tbl (x int);\nCREATE TABLE b (y int);\n";
  for (const statement of [
    "EXPLAIN SELECT x FROM tbl",
    "EXPLAIN (COSTS off) DELETE FROM tbl WHERE x = 1",
    "EXPLAIN INSERT INTO tbl VALUES (1)",
    "EXPLAIN MERGE INTO tbl USING b ON tbl.x = b.y WHEN MATCHED THEN DELETE",
    "EXPLAIN DECLARE c CURSOR FOR SELECT x FROM tbl",
    "EXPLAIN CREATE TABLE c AS SELECT x FROM tbl",
    "EXPLAIN CREATE MATERIALIZED VIEW c AS SELECT x FROM tbl",
  ]) {
    const source = head + statement;
    const analysis = languageService.analyze(source);
    assert.deepEqual(analysis.diagnostics, [], statement);
    // Two tables and their columns: the explained statement declares nothing.
    assert.equal(analysis.declarations.length, 4, statement);
    const at = source.indexOf("tbl", head.length);
    const reference = referenceAt(analysis, at);
    assert.ok(reference, statement);
    assert.deepEqual(
      definitions(reference, analysis).map(({ start }) => start),
      [source.indexOf("tbl")],
      statement,
    );
  }
  const marked = `${head}EXPLAIN SELECT x FROM ▮`;
  const completion = languageService.complete!(marked.replace("▮", ""), marked.indexOf("▮"));
  assert.ok(completion);
});
