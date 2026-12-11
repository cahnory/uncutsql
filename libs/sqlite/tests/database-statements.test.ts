// Maintenance, ATTACH, DETACH and EXPLAIN (ADR 0053 Decisions 2, 3 and 5).
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { ParseError } from "@uncutsql/codec";
import type { SchemaDiffError } from "@uncutsql/core";

import { dialect, languageService, sqliteModel, toDatabaseSchema } from "../src/index.ts";

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));
const print = (sql: string) => Effect.runSync(dialect.format(parse(sql)));
const model = (sql: string) => Effect.runSync(toDatabaseSchema(parse(sql)));
const refusals = (sql: string) => {
  const result = Effect.runSync(Effect.result(toDatabaseSchema(parse(sql))));
  return Result.isSuccess(result)
    ? []
    : (result.failure as SchemaDiffError).diagnostics.map(({ code, message, statement }) => ({
        code,
        message,
        statement,
      }));
};

const setup = `CREATE TABLE t (a, b);
CREATE INDEX t_a ON t (a);
CREATE VIEW v AS SELECT a FROM t;
CREATE TRIGGER tr AFTER INSERT ON t BEGIN SELECT 1; END;
CREATE TEMP TABLE tt (x);`;
const setupCount = parse(setup).length;

/** Whether SQLite runs `sql` after the setup. */
const runs = (sql: string) => {
  const database = new DatabaseSync(":memory:");
  database.exec(setup);
  try {
    database.exec(sql);
    return true;
  } catch {
    return false;
  } finally {
    database.close();
  }
};

test("maintenance, ATTACH, DETACH and EXPLAIN round-trip canonically", () => {
  for (const [sql, printed] of [
    ["ANALYZE", "ANALYZE"],
    ["ANALYZE main", 'ANALYZE "main"'],
    ["analyze main.t_a", 'ANALYZE "main"."t_a"'],
    ["REINDEX", "REINDEX"],
    ["REINDEX NOCASE", 'REINDEX "NOCASE"'],
    ["REINDEX EXPRESSIONS", 'REINDEX "EXPRESSIONS"'],
    ["REINDEX main.t", 'REINDEX "main"."t"'],
    ["VACUUM", "VACUUM"],
    ["VACUUM main", 'VACUUM "main"'],
    ["VACUUM INTO ''", "VACUUM INTO ''"],
    ["VACUUM main INTO ''", "VACUUM \"main\" INTO ''"],
    ["ATTACH ':memory:' AS a1", "ATTACH ':memory:' AS \"a1\""],
    ["ATTACH DATABASE ':memory:' AS a2", "ATTACH DATABASE ':memory:' AS \"a2\""],
    ["ATTACH ':mem' || 'ory:' AS a3", "ATTACH ':mem' || 'ory:' AS \"a3\""],
    ["DETACH aux", 'DETACH "aux"'],
    ["DETACH DATABASE aux", 'DETACH DATABASE "aux"'],
    ["EXPLAIN SELECT 1", 'EXPLAIN SELECT 1 AS "1"'],
    ["EXPLAIN DELETE FROM t", 'EXPLAIN DELETE FROM "t"'],
    ["EXPLAIN QUERY PLAN SELECT a FROM t WHERE a = 1"],
    ["EXPLAIN QUERY PLAN UPDATE t SET b = 'x'"],
    ["EXPLAIN CREATE TABLE u (a)"],
    ["EXPLAIN ROLLBACK", "EXPLAIN ROLLBACK"],
    ["EXPLAIN VACUUM", "EXPLAIN VACUUM"],
  ] as const) {
    const canonical = print(`${sql};`);
    if (printed !== undefined) {
      assert.equal(canonical, `${printed};`, sql);
    }
    assert.deepEqual(parse(canonical), parse(`${sql};`), sql);
    assert.equal(print(canonical), canonical, sql);
  }
  assert.deepEqual(parse("VACUUM; EXPLAIN QUERY PLAN ANALYZE main.t; DETACH DATABASE x;"), [
    { _tag: "Vacuum" },
    {
      _tag: "Explain",
      queryPlan: true,
      statement: { _tag: "Analyze", target: { name: "t", schema: "main" } },
    },
    { _tag: "Detach", database: true, name: "x" },
  ]);
});

test("forms that SQLite does not read are parse errors", () => {
  for (const sql of [
    "EXPLAIN EXPLAIN SELECT 1",
    "EXPLAIN QUERY PLAN EXPLAIN SELECT 1",
    "EXPLAIN QUERY SELECT 1",
    "EXPLAIN",
    "VACUUM main.t",
  ]) {
    assert.equal(runs(sql), false, sql);
    const error = Effect.runSync(Effect.flip(dialect.parse(`${sql};`)));
    assert.ok(error instanceof ParseError, sql);
  }
});

const reindexExpressions = (() => {
  try {
    new DatabaseSync(":memory:").exec("REINDEX EXPRESSIONS");
    return true;
  } catch {
    return false;
  }
})();

test("ANALYZE, REINDEX and VACUUM check their names as SQLite does", () => {
  const accepted = [
    "ANALYZE",
    "ANALYZE main",
    "ANALYZE TEMP",
    "ANALYZE t",
    "ANALYZE t_a",
    "ANALYZE tt",
    "ANALYZE v",
    "ANALYZE main.t",
    "ANALYZE main.t_a",
    "ANALYZE sqlite_schema",
    "REINDEX",
    "REINDEX binary",
    "REINDEX NoCase",
    "REINDEX RTRIM",
    "REINDEX EXPRESSIONS",
    "REINDEX t",
    "REINDEX t_a",
    "REINDEX v",
    "REINDEX main.t",
    "VACUUM",
    "VACUUM main",
    "VACUUM TEMP",
    "VACUUM INTO ''",
    "VACUUM main INTO (SELECT '')",
  ];
  for (const sql of accepted) {
    // `REINDEX EXPRESSIONS` is recent: Node 22's SQLite (3.50) does not know it.
    if (sql !== "REINDEX EXPRESSIONS" || reindexExpressions) {
      assert.equal(runs(sql), true, sql);
    }
    assert.deepEqual(refusals(`${setup} ${sql};`), [], sql);
    assert.deepEqual(model(`${setup} ${sql};`), model(setup), sql);
  }
  const missing = (verb: string, name: string) =>
    `${verb} ${name}: table or index ${name} is not declared`;
  for (const [sql, code, message] of [
    ["ANALYZE nope", "UndeclaredTable", missing("ANALYZE", "nope")],
    ["ANALYZE tr", "UndeclaredTable", missing("ANALYZE", "tr")],
    ["ANALYZE expressions", "UndeclaredTable", missing("ANALYZE", "expressions")],
    ["ANALYZE temp.t", "UndeclaredTable", missing("ANALYZE", "temp.t")],
    ["ANALYZE nope.t", "UndeclaredTable", missing("ANALYZE", "nope.t")],
    ["ANALYZE main.main", "UndeclaredTable", missing("ANALYZE", "main.main")],
    ["REINDEX nope", "UndeclaredTable", missing("REINDEX", "nope")],
    ["REINDEX main", "UndeclaredTable", missing("REINDEX", "main")],
    ["REINDEX main.nocase", "UndeclaredTable", missing("REINDEX", "main.nocase")],
    ["REINDEX main.expressions", "UndeclaredTable", missing("REINDEX", "main.expressions")],
    ["VACUUM nope", "UndeclaredTable", "VACUUM nope: schema nope is not declared"],
    ["VACUUM t INTO ''", "UndeclaredTable", "VACUUM t: schema t is not declared"],
    ["VACUUM INTO nope", "UndeclaredColumn", undefined],
    ["VACUUM INTO (SELECT a FROM nope)", "UndeclaredTable", undefined],
  ] as const) {
    assert.equal(runs(sql), false, sql);
    const [diagnostic, ...others] = refusals(`${setup} ${sql};`);
    assert.deepEqual(others, [], sql);
    assert.equal(diagnostic!.code, code, sql);
    assert.equal(diagnostic!.statement, setupCount, sql);
    if (message !== undefined) {
      assert.equal(diagnostic!.message, message, sql);
    }
  }
});

test("ATTACH and DETACH are not modelled yet", () => {
  assert.deepEqual(refusals("ATTACH ':memory:' AS a1; DETACH DATABASE a1;"), [
    {
      code: "NotModelledYet",
      message: "ATTACH DATABASE … AS a1: attached databases are not supported yet",
      statement: 0,
    },
    {
      code: "NotModelledYet",
      message: "DETACH DATABASE a1: attached databases are not supported yet",
      statement: 1,
    },
  ]);
});

test("EXPLAIN checks its statement as written and keeps none of its effect", () => {
  for (const sql of [
    "EXPLAIN CREATE TABLE u (a)",
    "EXPLAIN CREATE INDEX t_b ON t (b)",
    "EXPLAIN DROP TABLE t",
    "EXPLAIN ALTER TABLE t RENAME TO u",
    "EXPLAIN QUERY PLAN SELECT a FROM t",
    "EXPLAIN ROLLBACK",
    "EXPLAIN BEGIN",
    "EXPLAIN PRAGMA user_version=5",
  ]) {
    assert.equal(runs(sql), true, sql);
    assert.deepEqual(model(`${setup} ${sql};`), model(setup), sql);
  }
  // The index that the explained statement added to the table is gone.
  assert.deepEqual(
    refusals(`${setup} EXPLAIN CREATE INDEX t_b ON t (b); CREATE INDEX t_b ON t (b);`),
    [],
  );
  for (const [sql, code] of [
    ["EXPLAIN SELECT * FROM nope", "UndeclaredTable"],
    ["EXPLAIN QUERY PLAN UPDATE t SET c = 1", "UndeclaredColumn"],
    ["EXPLAIN DROP TABLE nope", "UndeclaredTable"],
    ["EXPLAIN CREATE TABLE t (a)", "DuplicateTable"],
    ["EXPLAIN ANALYZE nope", "UndeclaredTable"],
  ] as const) {
    assert.equal(runs(sql), false, sql);
    assert.deepEqual(
      refusals(`${setup} ${sql};`).map((item) => [item.code, item.statement]),
      [[code, setupCount]],
      sql,
    );
  }
  const created = "CREATE TABLE kept (a);";
  assert.deepEqual(model(`BEGIN; ${created} EXPLAIN ROLLBACK; COMMIT;`), model(created));
});

test("EXPLAIN is not a data statement of the replay", () => {
  const reported: unknown[] = [];
  const statements = parse(
    `${setup} EXPLAIN DELETE FROM t; BEGIN; COMMIT; EXPLAIN SELECT a FROM t;`,
  );
  Effect.runSync(
    toDatabaseSchema(statements, "after", { onDataStatement: (use) => reported.push(use) }),
  );
  assert.deepEqual(reported, []);
  const flow = Effect.runSync(sqliteModel().toDataFlow(statements))[setupCount]!;
  assert.deepEqual(flow, { _tag: "StructureFlow", statement: setupCount, steps: [] });
});

test("the language service reads table names of ANALYZE and REINDEX as references", () => {
  const source = "CREATE TABLE t (a); CREATE INDEX i ON t (a); ANALYZE t; REINDEX main.t;";
  const { diagnostics, occurrences, symbols } = languageService.analyze(
    `${source} ANALYZE i; ANALYZE main; REINDEX NOCASE; VACUUM; EXPLAIN CREATE TABLE u (a);`,
  );
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(
    symbols.map((symbol) => symbol.name),
    ["t", "i"],
  );
  assert.deepEqual(
    occurrences!.map(({ end, start }) => source.slice(start, end)).filter((text) => text === "t"),
    ["t", "t", "t"],
  );
});
