// Function migrations of ADR 0023 Decision 6: the `CREATE OR REPLACE` choice, rebuilt dependents,
// phases 3 to 12 around a drop and create, and the warnings. Native execution of the same plans
// lives in `tests/native/migrations.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseFunction } from "@uncutsql/core";

import { encodeMigration, lowerMigration } from "../src/index.ts";
import type { MigrationPlan } from "../src/index.ts";
import { changesResults } from "../src/migration/lower.ts";
import { replaceableInPlace } from "../src/model/functions.ts";
import { modelOf, upMigration } from "./workflow.ts";

const planOf = (beforeSql: string, afterSql: string): MigrationPlan => {
  const before = modelOf(beforeSql);
  const after = modelOf(afterSql);
  const result = Effect.runSync(
    Effect.result(lowerMigration(upMigration(before, after), before, after)),
  );
  assert.ok(Result.isSuccess(result), Result.isFailure(result) ? result.failure.message : "");
  return result.success;
};

const sqlOf = (beforeSql: string, afterSql: string): string =>
  Effect.runSync(encodeMigration(planOf(beforeSql, afterSql)));

/** The statements of a script, without the envelope and warnings. */
const statements = (text: string): readonly string[] =>
  text
    .split(/(?<=;)\n/)
    .filter((item) => item !== "BEGIN;" && item !== "COMMIT;" && !item.startsWith("--"));

/** Asserts that the statements starting with each prefix appear in this order. */
const assertOrder = (text: string, prefixes: readonly string[]) => {
  const lines = statements(text);
  const positions = prefixes.map((prefix) => {
    const index = lines.findIndex((line) => line.startsWith(prefix));
    assert.ok(index >= 0, `${prefix} in\n${text}`);
    return index;
  });
  assert.deepEqual(
    positions,
    positions.toSorted((left, right) => left - right),
    `${prefixes.join(" < ")} in\n${text}`,
  );
};

const only = (sql: string): DatabaseFunction => modelOf(sql).functions![0]!;

// ---------------------------------------------------------------------------
// The CREATE OR REPLACE choice (P7, P14).

const inPlace = (beforeSql: string, afterSql: string): boolean =>
  replaceableInPlace(only(beforeSql), only(afterSql));

test("a changed body, language and every attribute stay in place (P14)", () => {
  assert.ok(
    inPlace(
      "CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql STABLE STRICT SECURITY DEFINER PARALLEL SAFE COST 7 SET search_path = public AS $$ SELECT a $$",
      "CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE plpgsql AS $$ BEGIN RETURN a + 1; END $$",
    ),
  );
});

test("a changed result is a drop and create: type, setOf, or one of several columns (P7, P14)", () => {
  const base = "CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql AS $$ SELECT a $$";
  assert.ok(!inPlace(base, base.replace("RETURNS integer", "RETURNS bigint")));
  assert.ok(!inPlace(base, base.replace("RETURNS integer", "RETURNS SETOF integer")));
  const two =
    "CREATE FUNCTION f(a integer, OUT x integer, OUT y integer) LANGUAGE sql AS $$ SELECT a, a $$";
  assert.ok(!inPlace(two, two.replace("OUT y integer", "OUT z integer")));
  assert.ok(!inPlace(two, two.replace("OUT y integer", "OUT y bigint")));
  const table =
    "CREATE FUNCTION f() RETURNS TABLE (a integer, b integer) LANGUAGE sql AS $$ SELECT 1, 2 $$";
  assert.ok(!inPlace(table, table.replace("b integer", "c integer")));
});

test("a single OUT or TABLE column may be renamed in place, and TABLE (a t) is SETOF t (P7)", () => {
  assert.ok(
    inPlace(
      "CREATE FUNCTION f(a integer, OUT x integer) LANGUAGE sql AS $$ SELECT a $$",
      "CREATE FUNCTION f(a integer, OUT y integer) LANGUAGE sql AS $$ SELECT a $$",
    ),
  );
  assert.ok(
    inPlace(
      "CREATE FUNCTION f() RETURNS TABLE (a integer) LANGUAGE sql AS $$ SELECT 1 $$",
      "CREATE FUNCTION f() RETURNS TABLE (b integer) LANGUAGE sql AS $$ SELECT 1 $$",
    ),
  );
  assert.ok(
    inPlace(
      "CREATE FUNCTION f() RETURNS TABLE (a integer) LANGUAGE sql AS $$ SELECT 1 $$",
      "CREATE FUNCTION f() RETURNS SETOF integer LANGUAGE sql AS $$ SELECT 1 $$",
    ),
  );
});

test("a renamed input argument is a drop and create (P7)", () => {
  assert.ok(
    !inPlace(
      "CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$",
      "CREATE FUNCTION f(b integer) RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$",
    ),
  );
  assert.ok(
    !inPlace(
      "CREATE FUNCTION f(integer) RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$",
      "CREATE FUNCTION f(b integer) RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$",
    ),
  );
});

test("a removed default is a drop and create; an added or changed one stays in place (P7)", () => {
  const withDefault =
    "CREATE FUNCTION f(a integer DEFAULT 1) RETURNS integer LANGUAGE sql AS $$ SELECT a $$";
  const without = "CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql AS $$ SELECT a $$";
  assert.ok(!inPlace(withDefault, without));
  assert.ok(inPlace(without, withDefault));
  assert.ok(inPlace(withDefault, withDefault.replace("DEFAULT 1", "DEFAULT 2")));
});

test("only cost, rows and parallel leave results unchanged", () => {
  const base =
    "CREATE FUNCTION f(a integer) RETURNS SETOF integer LANGUAGE sql IMMUTABLE AS $$ SELECT a $$";
  const changes = (afterSql: string) => changesResults(only(base), only(afterSql));
  assert.ok(!changes(base.replace("IMMUTABLE", "IMMUTABLE COST 5 ROWS 10 PARALLEL SAFE")));
  assert.ok(changes(base.replace("IMMUTABLE", "STABLE")));
  assert.ok(changes(base.replace("IMMUTABLE", "IMMUTABLE STRICT")));
  assert.ok(changes(base.replace("SELECT a", "SELECT a + 1")));
  assert.ok(changes(base.replace("IMMUTABLE", "IMMUTABLE SET search_path = public")));
});

// ---------------------------------------------------------------------------
// Lowering.

const dependents = (fn: string) => `${fn};
CREATE TABLE t (
  a integer DEFAULT k(1) CHECK (k(a) < 1000),
  g integer NOT NULL GENERATED ALWAYS AS (k(a)) STORED,
  r integer DEFAULT k(2)
);
CREATE INDEX t_k_idx ON t (k(a));
CREATE VIEW v AS SELECT k(a) AS x FROM t`;
const k = (result: string, body: string, attributes = "") =>
  `CREATE FUNCTION k(integer) RETURNS ${result} LANGUAGE sql IMMUTABLE${attributes} AS $$ ${body} $$`;

test("a body change replaces in place and rebuilds indexes, CHECKs and stored generations (P16)", () => {
  const plan = planOf(
    dependents(k("integer", "SELECT $1 * 2")),
    dependents(k("integer", "SELECT $1 * 3")),
  );
  const sql = Effect.runSync(encodeMigration(plan));
  assert.deepEqual(statements(sql), [
    "DROP INDEX public.t_k_idx;",
    "ALTER TABLE public.t DROP CONSTRAINT t_a_check;",
    "CREATE OR REPLACE FUNCTION public.k(INTEGER) RETURNS INTEGER LANGUAGE sql IMMUTABLE AS $$ SELECT $1 * 3 $$;",
    "ALTER TABLE public.t ALTER COLUMN g SET EXPRESSION AS (public.k(a));",
    "ALTER TABLE public.t ADD CONSTRAINT t_a_check CHECK (public.k(a) < 1000);",
    "CREATE INDEX t_k_idx ON public.t (public.k(a));",
  ]);
  assert.deepEqual(
    plan.warnings.map(({ code, message }) => ({ code, message })),
    [
      {
        code: "FunctionDependentsRebuilt",
        message:
          "Function public.k(integer) changes in place, so its dependents are rebuilt: generated column public.t.g, CHECK constraint t_a_check of public.t, index public.t_k_idx; recomputing a stored generated column rewrites its table",
      },
    ],
  );
});

test("a cost, rows or parallel change alone replaces in place and rebuilds nothing", () => {
  const plan = planOf(
    dependents(k("integer", "SELECT $1 * 2")),
    dependents(k("integer", "SELECT $1 * 2", " PARALLEL SAFE COST 5")),
  );
  assert.deepEqual(statements(Effect.runSync(encodeMigration(plan))), [
    "CREATE OR REPLACE FUNCTION public.k(INTEGER) RETURNS INTEGER LANGUAGE sql IMMUTABLE PARALLEL SAFE COST 5 AS $$ SELECT $1 * 2 $$;",
  ]);
  assert.deepEqual(plan.warnings, []);
});

test("CREATE OR REPLACE writes the full definition, since it resets what it omits (P14)", () => {
  const sql = sqlOf(
    "CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql STABLE STRICT AS $$ SELECT a $$",
    "CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql STABLE STRICT SECURITY DEFINER SET search_path = public AS $$ SELECT a $$",
  );
  assert.deepEqual(statements(sql), [
    "CREATE OR REPLACE FUNCTION public.f(a INTEGER) RETURNS INTEGER LANGUAGE sql STABLE STRICT SECURITY DEFINER SET search_path TO public AS $$ SELECT a $$;",
  ]);
});

test("a result change drops and creates the function around every dependent (P9)", () => {
  const plan = planOf(
    dependents(k("integer", "SELECT $1 * 2")),
    dependents(k("bigint", "SELECT $1 * 3")).replace(",\n  r integer DEFAULT k(2)", ""),
  );
  const sql = Effect.runSync(encodeMigration(plan));
  assert.deepEqual(statements(sql), [
    // Phases 3, 4 and 6.
    "DROP VIEW public.v;",
    "DROP INDEX public.t_k_idx;",
    "ALTER TABLE public.t DROP CONSTRAINT t_a_check;",
    // Phase 6a: defaults, NOT NULL and generations, then removed columns that call the function.
    "ALTER TABLE public.t ALTER COLUMN a DROP DEFAULT;",
    "ALTER TABLE public.t ALTER COLUMN g DROP NOT NULL;",
    "ALTER TABLE public.t ALTER COLUMN g SET EXPRESSION AS (NULL::INTEGER);",
    "ALTER TABLE public.t DROP COLUMN r;",
    // Phases 7c and 8c.
    "DROP FUNCTION public.k(INTEGER) RESTRICT;",
    "CREATE FUNCTION public.k(INTEGER) RETURNS BIGINT LANGUAGE sql IMMUTABLE AS $$ SELECT $1 * 3 $$;",
    // Phase 9: restored defaults, generations and NOT NULL.
    "ALTER TABLE public.t ALTER COLUMN a SET DEFAULT public.k(1);",
    "ALTER TABLE public.t ALTER COLUMN g SET EXPRESSION AS (public.k(a));",
    "ALTER TABLE public.t ALTER COLUMN g SET NOT NULL;",
    // Phases 11 and 12.
    "ALTER TABLE public.t ADD CONSTRAINT t_a_check CHECK (public.k(a) < 1000);",
    "CREATE INDEX t_k_idx ON public.t (public.k(a));",
    "CREATE VIEW public.v AS SELECT public.k(a) AS x FROM public.t;",
  ]);
  assert.deepEqual(
    plan.warnings.map(({ code }) => code),
    ["ColumnDataLoss", "FunctionRecreated", "FunctionDependentsRebuilt"],
  );
  assert.equal(
    plan.warnings[1]!.message,
    "Function public.k(integer) is dropped and created: privileges and ownership set outside uncutsql are lost",
  );
  assert.match(plan.warnings[2]!.message, /^Function public\.k\(integer\) is dropped and created/);
});

test("a NOT NULL constraint released in phase 6a gets its declared name back", () => {
  const table = (fn: string) =>
    `${fn}; CREATE TABLE t (a integer, g integer CONSTRAINT g_present NOT NULL GENERATED ALWAYS AS (k(a)) STORED)`;
  assertOrder(sqlOf(table(k("integer", "SELECT $1")), table(k("bigint", "SELECT $1"))), [
    "ALTER TABLE public.t ALTER COLUMN g DROP NOT NULL",
    "ALTER TABLE public.t ALTER COLUMN g SET EXPRESSION AS (NULL::INTEGER)",
    "DROP FUNCTION",
    "CREATE FUNCTION",
    "ALTER TABLE public.t ALTER COLUMN g SET EXPRESSION AS (public.k(a))",
    "ALTER TABLE public.t ALTER COLUMN g SET NOT NULL",
    "ALTER TABLE public.t RENAME CONSTRAINT t_g_not_null TO g_present",
  ]);
});

test("a generation the after model ends is ended in phase 6a, keeping its values", () => {
  const sql = sqlOf(
    `${k("integer", "SELECT $1")}; CREATE TABLE t (a integer, g integer GENERATED ALWAYS AS (k(a)) STORED)`,
    `${k("bigint", "SELECT $1")}; CREATE TABLE t (a integer, g integer)`,
  );
  assertOrder(sql, ["ALTER TABLE public.t ALTER COLUMN g DROP EXPRESSION", "DROP FUNCTION"]);
  assert.equal(sql.match(/DROP EXPRESSION/g)?.length, 1);
});

test("functions are created before the defaults and tables that call them, and dropped after", () => {
  const sql = sqlOf(
    "CREATE FUNCTION old() RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$; CREATE TABLE t (a integer DEFAULT old())",
    "CREATE FUNCTION seed() RETURNS integer LANGUAGE sql AS $$ SELECT 2 $$; CREATE TABLE t (a integer DEFAULT seed()); CREATE TABLE u (b integer DEFAULT seed())",
  );
  assertOrder(sql, [
    "CREATE FUNCTION public.seed()",
    "ALTER TABLE public.t ALTER COLUMN a SET DEFAULT public.seed()",
    // Phase 9b, after the column work that removed the last dependent.
    "DROP FUNCTION public.old() RESTRICT",
    "CREATE TABLE public.u",
  ]);
});

test("argument-default callers are dropped first and created after (phases 7c and 8c)", () => {
  const plan = planOf(
    `CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql AS $$ SELECT a $$;
     CREATE FUNCTION g(b integer DEFAULT f(1)) RETURNS integer LANGUAGE sql AS $$ SELECT b $$`,
    `CREATE FUNCTION f(x integer) RETURNS integer LANGUAGE sql AS $$ SELECT x $$;
     CREATE FUNCTION g(b integer DEFAULT f(1)) RETURNS integer LANGUAGE sql AS $$ SELECT b $$`,
  );
  assert.deepEqual(statements(Effect.runSync(encodeMigration(plan))), [
    "DROP FUNCTION public.g(INTEGER), public.f(INTEGER) RESTRICT;",
    "CREATE FUNCTION public.f(x INTEGER) RETURNS INTEGER LANGUAGE sql AS $$ SELECT x $$;",
    "CREATE FUNCTION public.g(b INTEGER DEFAULT public.f(1)) RETURNS INTEGER LANGUAGE sql AS $$ SELECT b $$;",
  ]);
  assert.deepEqual(
    plan.warnings.map(({ code, message }) => [code, message.slice(0, 30)]),
    [
      ["FunctionRecreated", "Function public.f(integer) is "],
      ["FunctionRecreated", "Function public.g(integer) is "],
    ],
  );
});

test("removing one overload rewrites the callers that may resolve to it", () => {
  const before = `CREATE FUNCTION f(integer) RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT 1 $$;
    CREATE FUNCTION f(bigint) RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT 2 $$;
    CREATE TABLE t (a integer DEFAULT f(1), CHECK (f(a) > 0));
    CREATE INDEX t_f_idx ON t (f(a));
    CREATE VIEW v AS SELECT f(a) AS x FROM t`;
  const after = before.replace(
    "CREATE FUNCTION f(integer) RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT 1 $$;",
    "",
  );
  assertOrder(sqlOf(before, after), [
    "DROP VIEW public.v",
    "DROP INDEX public.t_f_idx",
    "ALTER TABLE public.t DROP CONSTRAINT t_a_check",
    "ALTER TABLE public.t ALTER COLUMN a SET DEFAULT public.f(1)",
    "DROP FUNCTION public.f(INTEGER) RESTRICT",
    "ALTER TABLE public.t ADD CONSTRAINT t_a_check",
    "CREATE INDEX t_f_idx",
    "CREATE VIEW public.v",
  ]);
});

test("a function removed with its dependents is dropped in phase 9b, after them", () => {
  const sql = sqlOf(
    `CREATE FUNCTION f(integer) RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT $1 $$;
     CREATE TABLE t (a integer, g integer GENERATED ALWAYS AS (f(a)) STORED);
     CREATE TABLE gone (b integer CHECK (f(b) > 0))`,
    "CREATE TABLE t (a integer)",
  );
  assertOrder(sql, [
    "DROP TABLE public.gone",
    "ALTER TABLE public.t DROP COLUMN g",
    "DROP FUNCTION public.f(INTEGER) RESTRICT",
  ]);
});
