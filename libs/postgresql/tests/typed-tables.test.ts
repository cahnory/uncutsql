// Typed tables (ADR 0056 Decision 11.1, PGT-09): CREATE TABLE … OF, ALTER TABLE … OF and NOT OF
// parse and print canonically; replay refuses them with NotModelledYet and applies nothing.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";

import { dialect, schema } from "../src/index.ts";
import type { AlterTable, CreateTable, CreateTemporaryTable } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const documentCodec = document(schema, trivia);

const roundTrip = (sql: string, expected = sql) => {
  const value = Effect.runSync(documentCodec.decode(sql));
  const printed = Effect.runSync(documentCodec.encode(value));
  assert.equal(printed.trim().replace(/;$/, ""), expected);
  assert.deepEqual(Effect.runSync(documentCodec.decode(printed)), value);
  return value[0];
};

const replay = (sql: string) =>
  Effect.runSync(
    Effect.result(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast))),
  );

const diagnostics = (sql: string) => {
  const result = replay(sql);
  assert.ok(Result.isFailure(result), `${sql} replays`);
  return (
    result.failure as { diagnostics: readonly { code: string; message: string }[] }
  ).diagnostics.map(({ code, message }) => `${code}: ${message}`);
};

test("CREATE TABLE … OF without a list parses and prints", () => {
  const table = roundTrip("create table s.t of s.ty", "CREATE TABLE s.t OF s.ty") as CreateTable;
  assert.equal(table._tag, "CreateTable");
  assert.deepEqual(table.ofType, { name: "ty", schema: "s" });
  assert.deepEqual(table.elements, []);
});

test("CREATE TABLE … OF takes WITH OPTIONS columns, constraints and the trailing clauses", () => {
  const table = roundTrip(
    "CREATE UNLOGGED TABLE IF NOT EXISTS t OF ty (\n  a WITH OPTIONS PRIMARY KEY,\n  b DEFAULT 1 NOT NULL,\n  c,\n  CONSTRAINT k CHECK (a > 0)\n) USING heap WITH (fillfactor = 70) TABLESPACE ts",
  ) as CreateTable;
  assert.deepEqual(
    table.elements.map((element) => element._tag),
    ["ColumnOptions", "ColumnOptions", "ColumnOptions", "Check"],
  );
  assert.deepEqual(table.elements[0], {
    _tag: "ColumnOptions",
    constraints: [{ _tag: "PrimaryKey" }],
    name: "a",
    withOptions: true,
  });
  assert.equal((table.elements[2] as { withOptions?: true }).withOptions, undefined);
  assert.equal(table.unlogged, true);
});

test("CREATE TEMP TABLE … OF parses and prints", () => {
  const table = roundTrip("CREATE TEMP TABLE t OF ty ON COMMIT DROP") as CreateTemporaryTable;
  assert.equal(table._tag, "CreateTemporaryTable");
  assert.deepEqual(table.table.ofType, { name: "ty" });
  assert.equal(table.onCommit, "DROP");
});

test("CREATE TABLE … OF takes PARTITION BY after the list, and the temporary form too", () => {
  const table = roundTrip(
    "CREATE TABLE t OF ty (\n  a WITH OPTIONS\n) PARTITION BY LIST (a)",
  ) as CreateTable;
  assert.deepEqual(table.partitionBy?.strategy, "list");
  const temporary = roundTrip(
    "CREATE TEMPORARY TABLE t OF ty PARTITION BY RANGE (a, b) ON COMMIT DROP",
  ) as CreateTemporaryTable;
  assert.equal(temporary.table.partitionBy?.key.length, 2);
});

test("a typed table takes neither a column type, LIKE, INHERITS nor an empty list", () => {
  for (const sql of [
    "CREATE TABLE t OF ty (a integer)",
    "CREATE TABLE t OF ty (LIKE s)",
    "CREATE TABLE t OF ty ()",
    "CREATE TABLE t OF ty INHERITS (p)",
  ]) {
    assert.ok(Result.isFailure(Effect.runSync(Effect.result(dialect.parse(sql)))), sql);
  }
});

test("ALTER TABLE … OF and NOT OF parse and print", () => {
  const alter = roundTrip(
    "alter table t of s.ty, not of",
    "ALTER TABLE t OF s.ty, NOT OF",
  ) as AlterTable;
  assert.deepEqual(alter.actions, [
    { _tag: "Of", type: { name: "ty", schema: "s" } },
    { _tag: "NotOf" },
  ]);
});

test("replay refuses a typed CREATE TABLE and applies nothing", () => {
  for (const sql of [
    "CREATE TABLE t OF ty",
    "CREATE TABLE t OF ty (a WITH OPTIONS NOT NULL)",
    "CREATE TEMP TABLE t OF ty",
  ]) {
    const found = diagnostics(sql);
    assert.equal(found.length, 1, sql);
    assert.match(
      found[0]!,
      /^NotModelledYet: CREATE TABLE .*t OF ty: typed tables are not modelled yet/,
    );
  }
  // Nothing is declared: a later use of the table does not find it.
  const later = diagnostics("CREATE TABLE t OF ty; ALTER TABLE t ADD COLUMN b integer");
  assert.equal(later.filter((item) => item.startsWith("NotModelledYet")).length, 1);
  assert.ok(later.length >= 2);
});

test("replay refuses a whole ALTER TABLE that holds OF or NOT OF", () => {
  const of = diagnostics("CREATE TABLE t (a integer); ALTER TABLE t ADD COLUMN b integer, OF ty");
  assert.equal(of.length, 1);
  assert.match(of[0]!, /^NotModelledYet: .*OF ty: typed tables are not modelled yet/);
  const notOf = diagnostics("CREATE TABLE t (a integer); ALTER TABLE t NOT OF");
  assert.equal(notOf.length, 1);
  assert.match(notOf[0]!, /^NotModelledYet: .*NOT OF: typed tables are not modelled yet/);
});
