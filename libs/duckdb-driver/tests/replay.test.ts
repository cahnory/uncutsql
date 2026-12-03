// Native checks of the static replay rules of ADR 0036 slice S7-1: the pinned DuckDB engine and
// `toDatabaseSchema` accept and refuse the same scripts, hypothesis H3 included. Skipped under
// `UNCUTSQL_DUCKDB=off`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { dialect } from "@uncutsql/duckdb";
import { nativeEngine } from "@uncutsql/duckdb/native-testing";

const engine = nativeEngine();

const replays = (sql: string): boolean =>
  Result.isSuccess(
    Effect.runSync(
      Effect.result(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast))),
    ),
  );

/** The statement that DuckDB refuses, from 0, or `undefined` when it runs the whole script. */
const refused = (statements: readonly string[]): Promise<number | undefined> =>
  engine.withInstance(async (connection) => {
    for (const [index, statement] of statements.entries()) {
      try {
        await connection.run(statement);
      } catch {
        return index;
      }
    }
    return undefined;
  });

const view = ["CREATE TABLE t (a INTEGER, b INTEGER)", "CREATE VIEW v AS SELECT a, b FROM t"];
const keys = ["CREATE TABLE p (id INTEGER PRIMARY KEY)", "CREATE TABLE c (p INTEGER REFERENCES p)"];
const indexed = ["CREATE SCHEMA s", "CREATE TABLE s.t (a INTEGER)", "CREATE INDEX i ON s.t (a)"];

const accepted: readonly (readonly string[])[] = [
  ["BEGIN", "CREATE TABLE t (a INTEGER)", "COMMIT"],
  ["BEGIN TRANSACTION", "COMMIT TRANSACTION", "BEGIN WORK", "COMMIT WORK"],
  // H3: a later drop of what a view reads is not refused.
  [...view, "DROP TABLE t"],
  [...view, "CREATE VIEW w AS SELECT a FROM v", "DROP VIEW v"],
  // DROP TABLE takes the table's indexes: their names are free again.
  [...indexed, "DROP TABLE s.t", "CREATE TABLE s.u (a INTEGER)", "CREATE INDEX i ON s.u (a)"],
  [...indexed, "DROP INDEX s.i RESTRICT", "DROP TABLE s.t RESTRICT", "DROP SCHEMA s RESTRICT"],
  [...keys, "DROP TABLE c", "DROP TABLE p"],
  ["CREATE TABLE t (id INTEGER PRIMARY KEY, up INTEGER REFERENCES t)", "DROP TABLE t"],
];

// Each script is refused at its last statement.
const rejected: readonly (readonly string[])[] = [
  ["DROP TABLE t"],
  ["DROP VIEW v"],
  ["DROP INDEX i"],
  ["DROP SCHEMA s"],
  ["DROP SCHEMA main"],
  [...view, "DROP TABLE v"],
  [...view, "DROP VIEW t"],
  // H3: a view body is bound at CREATE VIEW, through the views it reads.
  ["CREATE VIEW v AS SELECT a FROM t"],
  [...view, "DROP TABLE t", "CREATE VIEW w AS SELECT a FROM v"],
  [...keys, "DROP TABLE p"],
  [...indexed, "DROP INDEX i"],
  [...indexed, "DROP SCHEMA s"],
  [...indexed, "DROP TABLE s.t", "DROP INDEX s.i"],
  [
    "CREATE TABLE t (a INTEGER)",
    "CREATE SCHEMA s",
    "CREATE VIEW s.v AS SELECT a FROM t",
    "DROP SCHEMA s",
  ],
];

test("DuckDB runs the scripts that static replay accepts", { skip: engine.skip }, async () => {
  for (const statements of accepted) {
    const sql = statements.join(";\n");
    assert.equal(await refused(statements), undefined, sql);
    assert.ok(replays(sql), sql);
  }
});

test("DuckDB refuses the statement that static replay refuses", { skip: engine.skip }, async () => {
  for (const statements of rejected) {
    const sql = statements.join(";\n");
    assert.equal(await refused(statements), statements.length - 1, sql);
    assert.ok(!replays(sql), sql);
    assert.ok(statements.length === 1 || replays(statements.slice(0, -1).join(";\n")), sql);
  }
});
