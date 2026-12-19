// Statistics in a migration (ADR 0061 Decisions 2.5 and 14.2, PGO-12-4): what `generate` writes and
// in which order. The fixtures `migrations/statistics-*` run natively, up and down, through the driver.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { encodeMigration, lowerMigration } from "../src/index.ts";
import { modelOf, upMigration } from "./workflow.ts";

const statementsOf = (beforeSql: string, afterSql: string, down = false): readonly string[] => {
  const before = modelOf(beforeSql);
  const after = modelOf(afterSql);
  const lowered = down
    ? lowerMigration(upMigration(after, before), after, before)
    : lowerMigration(upMigration(before, after), before, after);
  return Effect.runSync(Effect.flatMap(lowered, encodeMigration))
    .split(/(?<=;)\n/)
    .filter((item) => item !== "BEGIN;" && item !== "COMMIT;" && !item.startsWith("--"));
};

const table = "CREATE TABLE t (a integer, b integer);";
const stats = "CREATE STATISTICS s ON a, b FROM t;";

test("created statistics follow their table, with their target and owner", () => {
  assert.deepEqual(
    statementsOf(
      "",
      `${table} ${stats} ALTER STATISTICS s SET STATISTICS 5; ALTER STATISTICS s OWNER TO pg_read_all_data;`,
    ),
    [
      "CREATE TABLE public.t (\n  a INTEGER,\n  b INTEGER\n);",
      "CREATE STATISTICS public.s ON a, b FROM public.t;",
      "ALTER STATISTICS public.s SET STATISTICS 5;",
      "ALTER STATISTICS public.s OWNER TO pg_read_all_data;",
    ],
  );
});

test("removed statistics are dropped, and written as nothing with their table", () => {
  assert.deepEqual(statementsOf(`${table} ${stats}`, table), ["DROP STATISTICS public.s;"]);
  assert.deepEqual(statementsOf(`${table} ${stats}`, ""), ["DROP TABLE public.t;"]);
});

test("a target or owner change is altered in place", () => {
  const set = (target: string) => `${table} ${stats} ALTER STATISTICS s SET STATISTICS ${target};`;
  assert.deepEqual(statementsOf(set("1"), set("2")), [
    "ALTER STATISTICS public.s SET STATISTICS 2;",
  ]);
  assert.deepEqual(statementsOf(set("1"), `${table} ${stats}`), [
    "ALTER STATISTICS public.s SET STATISTICS DEFAULT;",
  ]);
  const owned = `${table} ${stats} ALTER STATISTICS s OWNER TO pg_read_all_data;`;
  assert.deepEqual(statementsOf(`${table} ${stats}`, owned), [
    "ALTER STATISTICS public.s OWNER TO pg_read_all_data;",
  ]);
  assert.deepEqual(statementsOf(owned, `${table} ${stats}`), [
    "ALTER STATISTICS public.s OWNER TO CURRENT_USER;",
  ]);
});

test("any other change is a drop and a create, which keeps the target", () => {
  assert.deepEqual(
    statementsOf(
      `${table} ${stats} ALTER STATISTICS s SET STATISTICS 5;`,
      `${table} CREATE STATISTICS s (mcv) ON a, b FROM t; ALTER STATISTICS s SET STATISTICS 5;`,
    ),
    [
      "DROP STATISTICS public.s;",
      "CREATE STATISTICS public.s (mcv) ON a, b FROM public.t;",
      "ALTER STATISTICS public.s SET STATISTICS 5;",
    ],
  );
});

test("statistics move to another table by a drop and a create", () => {
  assert.deepEqual(
    statementsOf(
      `${table} CREATE TABLE u (a integer, b integer); ${stats}`,
      `${table} CREATE TABLE u (a integer, b integer); CREATE STATISTICS s ON a, b FROM u;`,
    ),
    ["DROP STATISTICS public.s;", "CREATE STATISTICS public.s ON a, b FROM public.u;"],
  );
});

test("statistics that read a dropped column go before it and come back after", () => {
  assert.deepEqual(
    statementsOf(
      "CREATE TABLE t (a integer, b integer, c integer); CREATE STATISTICS s ON a, (b + c) FROM t;",
      "CREATE TABLE t (a integer, b integer); CREATE STATISTICS s ON a, b FROM t;",
    ),
    [
      "DROP STATISTICS public.s;",
      "ALTER TABLE public.t DROP COLUMN c;",
      "CREATE STATISTICS public.s ON a, b FROM public.t;",
    ],
  );
});

test("a retyped column gets its statistics target back", () => {
  const bigger = "CREATE TABLE t (a bigint, b integer);";
  assert.deepEqual(
    statementsOf(
      `${table} ${stats} ALTER STATISTICS s SET STATISTICS 5;`,
      `${bigger} ${stats} ALTER STATISTICS s SET STATISTICS 5;`,
    ),
    [
      "ALTER TABLE public.t ALTER COLUMN a TYPE BIGINT USING a::BIGINT;",
      "ALTER STATISTICS public.s SET STATISTICS 5;",
    ],
  );
  assert.deepEqual(statementsOf(`${table} ${stats}`, `${bigger} ${stats}`), [
    "ALTER TABLE public.t ALTER COLUMN a TYPE BIGINT USING a::BIGINT;",
  ]);
});

test("statistics on a materialized view that is created again come back", () => {
  const view = (query: string) =>
    `${table} CREATE MATERIALIZED VIEW m AS ${query}; CREATE STATISTICS s ON a, b FROM m;`;
  const lines = statementsOf(view("SELECT a, b FROM t"), view("SELECT a, b FROM t WHERE a > 0"));
  const at = (text: string) => lines.findIndex((line) => line.startsWith(text));
  assert.ok(at("DROP MATERIALIZED VIEW") >= 0);
  assert.ok(at("CREATE MATERIALIZED VIEW") > at("DROP MATERIALIZED VIEW"));
  assert.equal(at("CREATE STATISTICS"), lines.length - 1);
  assert.equal(lines.filter((line) => line.startsWith("DROP STATISTICS")).length, 0);
});

test("a schema without statistics writes none", () => {
  assert.equal(
    statementsOf("", table).some((line) => /STATISTICS/.test(line)),
    false,
  );
});
