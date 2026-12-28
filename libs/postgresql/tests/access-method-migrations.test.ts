// `generate` for access methods (ADR 0073 Decisions 2.5 and 6.8, PGC-02-8): created after the
// handler function and before the relations that use them, dropped after those relations changed,
// and a table method whose handler changes recreated through heap. The native runs are the
// `access-methods-*` migration fixtures and `tests/native/access-methods.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { downMigration, modelOf, script, upMigration } from "./workflow.ts";

const handlers = `
  CREATE FUNCTION h1(internal) RETURNS table_am_handler LANGUAGE internal AS 'heap_tableam_handler';
  CREATE FUNCTION h2(internal) RETURNS table_am_handler LANGUAGE internal AS 'heap_tableam_handler';`;

const generated = (before: string, after: string, down = false): string[] => {
  const b = modelOf(before);
  const a = modelOf(after);
  const up = upMigration(b, a);
  const migration = down ? downMigration(up) : up;
  assert.ok(typeof migration !== "string");
  const text = Effect.runSync(down ? script(migration, a, b) : script(migration, b, a));
  return text
    .split("\n")
    .filter((line) => !["BEGIN;", "COMMIT;", ""].includes(line))
    .map((line) => line.replace(/\(.*$/, ""));
};

test("a method is created after its handler and before the relations that use it", () => {
  assert.deepEqual(
    generated(
      handlers,
      `${handlers} CREATE ACCESS METHOD m TYPE TABLE HANDLER h1; CREATE TABLE t (a integer) USING m;`,
    ),
    [
      "CREATE ACCESS METHOD m TYPE TABLE HANDLER public.h1;",
      "CREATE TABLE public.t ",
      "  a INTEGER",
      ") USING m;",
    ],
  );
  assert.deepEqual(
    generated("", `${handlers} CREATE ACCESS METHOD m TYPE TABLE HANDLER h1;`).map((line) =>
      line.slice(0, 30),
    ),
    ["CREATE FUNCTION public.h1", "CREATE FUNCTION public.h2", "CREATE ACCESS METHOD m TYPE TA"],
  );
});

test("methods are dropped in reverse, once their relations moved to another method", () => {
  const before = `${handlers}
    CREATE ACCESS METHOD m1 TYPE TABLE HANDLER h1; CREATE ACCESS METHOD m2 TYPE INDEX HANDLER bthandler;
    CREATE TABLE t (a integer) USING m1;`;
  assert.deepEqual(generated(before, `${handlers} CREATE TABLE t (a integer);`), [
    "ALTER TABLE public.t SET ACCESS METHOD DEFAULT;",
    "DROP ACCESS METHOD m2;",
    "DROP ACCESS METHOD m1;",
  ]);
});

test("a changed handler recreates a table method through heap", () => {
  const before = `${handlers} CREATE ACCESS METHOD m TYPE TABLE HANDLER h1;
    CREATE TABLE kept (a integer) USING m; CREATE TABLE leaves (a integer) USING m;
    CREATE TABLE joins (a integer); CREATE MATERIALIZED VIEW v USING m AS SELECT 1 AS a;`;
  const after = `${handlers} CREATE ACCESS METHOD m TYPE TABLE HANDLER h2;
    CREATE TABLE kept (a integer) USING m; CREATE TABLE leaves (a integer);
    CREATE TABLE joins (a integer) USING m; CREATE MATERIALIZED VIEW v USING m AS SELECT 1 AS a;`;
  assert.deepEqual(generated(before, after), [
    "ALTER TABLE public.leaves SET ACCESS METHOD DEFAULT;",
    "ALTER TABLE public.kept SET ACCESS METHOD heap;",
    "ALTER MATERIALIZED VIEW public.v SET ACCESS METHOD heap;",
    "DROP ACCESS METHOD m;",
    "CREATE ACCESS METHOD m TYPE TABLE HANDLER public.h2;",
    "ALTER TABLE public.joins SET ACCESS METHOD m;",
    "ALTER TABLE public.kept SET ACCESS METHOD m;",
    "ALTER MATERIALIZED VIEW public.v SET ACCESS METHOD m;",
  ]);
});

test("a recreated method with no relation is dropped and created", () => {
  assert.deepEqual(
    generated(
      `${handlers} CREATE ACCESS METHOD m TYPE TABLE HANDLER h1;`,
      `${handlers} CREATE ACCESS METHOD m TYPE TABLE HANDLER h2;`,
    ),
    ["DROP ACCESS METHOD m;", "CREATE ACCESS METHOD m TYPE TABLE HANDLER public.h2;"],
  );
});
