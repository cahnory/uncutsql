// ALTER TABLE on a partitioned table and on a partition (ADR 0056 Decisions 4.2, 5.9 and 7.3, PGT-08-5): an action recurses
// to every partition, sub-partitions included, unless `ONLY`, with the refusals of PostgreSQL 18, and costs a lock on each
// table and a rewrite or a scan on the leaf partitions only. `tests/native/partitions.ts` compares the same cases with
// PostgreSQL 18.7.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { CostItem, DatabaseSchema, DatabaseTable } from "@uncutsql/core";

import { dialect } from "../src/index.ts";
import { forms, refusals, tree } from "./fixtures/partition-alter-cases.ts";

const replay = (sql: string) =>
  Effect.runSync(
    Effect.result(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast))),
  );

const modelFor = (sql: string): DatabaseSchema => {
  const result = replay(sql);
  assert.ok(
    Result.isSuccess(result),
    `${sql}: ${Result.isFailure(result) ? JSON.stringify(result.failure) : ""}`,
  );
  return result.success;
};

const column = (model: DatabaseSchema, table: string, name: string) =>
  (model.tables as readonly DatabaseTable[])
    .find((item) => item.name === table)
    ?.columns.find((item) => item.name === name);

const kinds = (model: DatabaseSchema, table: string, name: string) =>
  column(model, table, name)?.constraints.map((item) => item.kind);

for (const [name, sql] of forms) {
  test(`${name} is accepted`, () => {
    modelFor(tree + sql);
  });
}

for (const [name, sql, expected] of refusals) {
  test(`${name} is refused with PostgreSQL's message`, () => {
    const result = replay(tree + sql);
    assert.ok(Result.isFailure(result), `${sql} replays`);
    const { diagnostics } = result.failure as {
      diagnostics?: readonly { code: string; message: string }[];
    };
    const found = diagnostics?.map(({ code, message }) => `${code}: ${message}`).at(-1);
    assert.equal(found, expected);
  });
}

test("ADD COLUMN, DROP COLUMN, TYPE and RENAME reach every partition, sub-partitions included", () => {
  const added = modelFor(`${tree}ALTER TABLE p ADD COLUMN z integer NOT NULL`);
  for (const table of ["p", "c", "d", "e"]) {
    assert.ok(column(added, table, "z"), `${table} has z`);
    assert.ok(kinds(added, table, "z")?.includes("NotNull"), `${table}.z is NOT NULL`);
  }
  const dropped = modelFor(`${tree}ALTER TABLE p DROP COLUMN n`);
  for (const table of ["p", "c", "d", "e"]) {
    assert.equal(column(dropped, table, "n"), undefined, `${table} has no n`);
  }
  const typed = modelFor(`${tree}ALTER TABLE p ALTER COLUMN n TYPE bigint`);
  const renamed = modelFor(`${tree}ALTER TABLE p RENAME COLUMN n TO m`);
  for (const table of ["p", "c", "d", "e"]) {
    assert.match(
      JSON.stringify(column(typed, table, "n")?.dataType),
      /bigint/i,
      `${table}.n is bigint`,
    );
    assert.ok(column(renamed, table, "m"), `${table} has m`);
  }
});

test("SET DEFAULT on a partition stays on it, and ONLY stays on the named table", () => {
  const own = modelFor(`${tree}ALTER TABLE e ALTER COLUMN n SET DEFAULT 7`);
  assert.ok(!kinds(own, "p", "n")?.includes("Default"));
  assert.ok(kinds(own, "e", "n")?.includes("Default"));
  const only = modelFor(`${tree}ALTER TABLE ONLY p ALTER COLUMN n SET DEFAULT 7`);
  assert.ok(kinds(only, "p", "n")?.includes("Default"));
  assert.ok(!kinds(only, "e", "n")?.includes("Default"));
  const down = modelFor(`${tree}ALTER TABLE p ALTER COLUMN n SET DEFAULT 7`);
  for (const table of ["p", "c", "d", "e"]) {
    assert.ok(kinds(down, table, "n")?.includes("Default"), `${table}.n default`);
  }
});

test("inheritance and plain tables behave as before", () => {
  const sql =
    "CREATE TABLE r (a integer); CREATE TABLE s () INHERITS (r); ALTER TABLE r ADD COLUMN z integer; CREATE TABLE t (a integer); ALTER TABLE t ADD COLUMN z integer";
  const model = modelFor(sql);
  assert.ok(column(model, "s", "z"));
  assert.ok(column(model, "t", "z"));
});

const costs = (sql: string) =>
  Effect.runSync(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDataFlow!(ast)))
    .at(-1)!
    .costs!.map((item: CostItem) => {
      const on = "table" in item && item.table ? item.table.name : "";
      return item._tag === "Lock"
        ? `lock ${on}`
        : item._tag === "Scan"
          ? `scan ${item.reason} ${on}`
          : `${item._tag} ${on}`;
    })
    .toSorted();

test("a partitioned table is locked but neither rewritten nor scanned, its leaf partitions are", () => {
  assert.deepEqual(costs(`${tree}ALTER TABLE p ALTER COLUMN n TYPE bigint`), [
    "Rewrite d",
    "Rewrite e",
    "lock c",
    "lock d",
    "lock e",
    "lock p",
  ]);
  assert.deepEqual(costs(`${tree}ALTER TABLE p ADD CONSTRAINT nc CHECK (n > 0)`), [
    "lock c",
    "lock d",
    "lock e",
    "lock p",
    "scan check d",
    "scan check e",
  ]);
  assert.deepEqual(costs(`${tree}ALTER TABLE ONLY p ALTER COLUMN n SET DEFAULT 1`), ["lock p"]);
});
