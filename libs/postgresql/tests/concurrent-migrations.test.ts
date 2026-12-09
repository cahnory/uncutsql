// Concurrent index steps of ADR 0030 (Decisions 1 and 3): steps after `COMMIT`, fallbacks and
// warnings, comment placement, toggle-only plans, new enum labels, down plans and encoding.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseMigration, DatabaseSchema } from "@uncutsql/core";

import { encodeMigration, lowerMigration, MigrationPlanError } from "../src/index.ts";
import { downMigration, modelOf, upMigration } from "./workflow.ts";
import type { Resolutions } from "./workflow.ts";

const stepsComment =
  "-- Statements after COMMIT run one at a time outside the transaction: a failed apply resumes at the failed one.";
const optInComment = "-- Only the CONCURRENTLY opt-in of an index changes: no statement to run.";

const run = (migration: DatabaseMigration, before: DatabaseSchema, after: DatabaseSchema) => {
  const plan = Effect.runSync(lowerMigration(migration, before, after));
  return { plan, sql: Effect.runSync(encodeMigration(plan)) };
};

const lowered = (beforeSql: string, afterSql: string, resolutions?: Resolutions) => {
  const before = modelOf(beforeSql);
  const after = modelOf(afterSql);
  return run(upMigration(before, after, resolutions), before, after);
};

/** The lines of a script: warnings, the body of the transaction and the steps. */
const parts = (sql: string) => {
  const lines = sql.split("\n");
  const begin = lines.indexOf("BEGIN;");
  const commit = lines.indexOf("COMMIT;");
  return {
    body: lines.slice(begin + 1, commit),
    steps: lines.slice(commit + 1),
    warnings: lines.slice(0, begin).filter((line) => line.startsWith("-- WARNING: ")),
  };
};

const fallbacks = (sql: string) =>
  parts(sql)
    .warnings.filter((line) => line.includes(" is built in the migration transaction: "))
    .map((line) => line.slice("-- WARNING: ".length));

const orders = "CREATE TABLE orders (status text, ref text);";

test("concurrent steps follow COMMIT: drops, then builds, each with its comment", () => {
  const { sql } = lowered(
    `${orders} CREATE INDEX CONCURRENTLY orders_status_idx ON orders (status);`,
    `CREATE TABLE orders (status text, ref text, created_at timestamptz);
     CREATE INDEX CONCURRENTLY orders_created_idx ON orders (created_at);
     COMMENT ON INDEX orders_created_idx IS 'Recent orders.';`,
  );
  assert.equal(
    sql,
    [
      stepsComment,
      "BEGIN;",
      "ALTER TABLE public.orders ADD COLUMN created_at TIMESTAMP WITH TIME ZONE;",
      "COMMIT;",
      "DROP INDEX CONCURRENTLY public.orders_status_idx;",
      "CREATE INDEX CONCURRENTLY orders_created_idx ON public.orders (created_at);",
      "COMMENT ON INDEX public.orders_created_idx IS 'Recent orders.';",
    ].join("\n"),
  );
});

test("drops keep phase 4 order and builds phase 12 order; other statements stay inside", () => {
  const { plan, sql } = lowered(
    `${orders} CREATE TABLE u (a integer);
     CREATE INDEX CONCURRENTLY b ON orders (status); CREATE INDEX plain ON orders (ref);
     CREATE INDEX CONCURRENTLY a ON u (a);`,
    `${orders} CREATE TABLE u (a integer);
     CREATE INDEX CONCURRENTLY d ON orders (ref); CREATE INDEX other ON orders (status);
     CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS c ON u (a);
     COMMENT ON INDEX other IS 'kept inside';`,
  );
  const { body, steps } = parts(sql);
  assert.deepEqual(body, [
    "DROP INDEX public.plain;",
    "CREATE INDEX other ON public.orders (status);",
    "COMMENT ON INDEX public.other IS 'kept inside';",
  ]);
  assert.deepEqual(steps, [
    "DROP INDEX CONCURRENTLY public.b;",
    "DROP INDEX CONCURRENTLY public.a;",
    "CREATE INDEX CONCURRENTLY d ON public.orders (ref);",
    "CREATE UNIQUE INDEX CONCURRENTLY c ON public.u (a);",
  ]);
  assert.deepEqual(plan.warnings, []);
});

test("a migration whose only change is concurrent has an empty transaction", () => {
  const { sql } = lowered(orders, `${orders} CREATE INDEX CONCURRENTLY i ON orders (ref);`);
  assert.equal(
    sql,
    [stepsComment, "BEGIN;", "COMMIT;", "CREATE INDEX CONCURRENTLY i ON public.orders (ref);"].join(
      "\n",
    ),
  );
});

test("a changed comment of a kept concurrent index stays in the transaction", () => {
  const index = `${orders} CREATE INDEX CONCURRENTLY i ON orders (ref);`;
  const { plan, sql } = lowered(index, `${index} COMMENT ON INDEX i IS 'new';`);
  assert.deepEqual(parts(sql).body, ["COMMENT ON INDEX public.i IS 'new';"]);
  assert.equal(plan.steps, undefined);
});

test("a changed concurrent unique index is dropped, then built, with a warning", () => {
  const { sql } = lowered(
    `${orders} CREATE UNIQUE INDEX CONCURRENTLY orders_ref_key ON orders (ref);`,
    `${orders} CREATE UNIQUE INDEX CONCURRENTLY orders_ref_key ON orders (ref, status);`,
  );
  assert.deepEqual(parts(sql).warnings, [
    "-- WARNING: unique index public.orders.orders_ref_key is not enforced between its concurrent drop and build",
  ]);
  assert.deepEqual(parts(sql).body, []);
  assert.deepEqual(parts(sql).steps, [
    "DROP INDEX CONCURRENTLY public.orders_ref_key;",
    "CREATE UNIQUE INDEX CONCURRENTLY orders_ref_key ON public.orders (ref, status);",
  ]);
});

test("a change of the opt-in alone encodes to a comment and an empty transaction", () => {
  const plain = `${orders} CREATE INDEX i ON orders (ref);`;
  const keyed = `${orders} CREATE INDEX CONCURRENTLY i ON orders (ref);`;
  for (const [before, after] of [
    [plain, keyed],
    [keyed, plain],
  ] as const) {
    const { plan, sql } = lowered(before, after);
    assert.deepEqual(plan, { operations: [], optInChanged: true, warnings: [] });
    assert.equal(sql, [optInComment, "BEGIN;", "COMMIT;"].join("\n"));
  }
  assert.equal(lowered(keyed, keyed).sql, "BEGIN;\nCOMMIT;");
  // With other statements, nothing is added.
  assert.equal(
    lowered(plain, `${keyed} CREATE TABLE u (a integer);`).sql,
    ["BEGIN;", "CREATE TABLE public.u (\n  a INTEGER\n);", "COMMIT;"].join("\n"),
  );
});

test("one side's key governs its step of a changed index", () => {
  const plain = `${orders} CREATE INDEX i ON orders (ref);`;
  const keyed = `${orders} CREATE INDEX CONCURRENTLY i ON orders (status);`;
  const optedIn = lowered(plain, keyed);
  assert.deepEqual(parts(optedIn.sql).body, ["DROP INDEX public.i;"]);
  assert.deepEqual(parts(optedIn.sql).steps, [
    "CREATE INDEX CONCURRENTLY i ON public.orders (status);",
  ]);
  const optedOut = lowered(keyed, plain);
  assert.deepEqual(parts(optedOut.sql).body, [
    "DROP INDEX public.i;",
    "CREATE INDEX i ON public.orders (ref);",
  ]);
  assert.deepEqual(fallbacks(optedOut.sql), [
    "index public.orders.i is built in the migration transaction: the migration creates another relation named public.i in the transaction",
  ]);
});

test("an index of a created table is built in the transaction without a warning", () => {
  const { plan, sql } = lowered(
    "",
    "CREATE TABLE t (a integer); CREATE INDEX CONCURRENTLY i ON t (a); COMMENT ON INDEX i IS 'c';",
  );
  assert.deepEqual(parts(sql).body.slice(-2), [
    "CREATE INDEX i ON public.t (a);",
    "COMMENT ON INDEX public.i IS 'c';",
  ]);
  assert.equal(plan.steps, undefined);
  assert.deepEqual(plan.warnings, []);
});

test("an index of a dropped table goes with it, guarded or not", () => {
  const before = "CREATE TABLE t (a integer); CREATE INDEX CONCURRENTLY i ON t (a);";
  for (const action of ["drop", "drop_if_empty"] as const) {
    const { plan, sql } = lowered(before, "", { "public.t": { action } });
    assert.doesNotMatch(sql, /INDEX/);
    assert.equal(plan.steps, undefined);
  }
});

test("fallback: a foreign key that only this unique index resolves keeps the build inside", () => {
  const before = "CREATE TABLE p (a integer); CREATE TABLE c (a integer);";
  const index = "CREATE UNIQUE INDEX CONCURRENTLY p_a ON p (a);";
  const warning =
    "index public.p.p_a is built in the migration transaction: a foreign key added by the migration to public.c resolves its referenced columns only through this unique index; add the foreign key in a later migration";
  for (const after of [
    `CREATE TABLE p (a integer); ${index} CREATE TABLE c (a integer REFERENCES p (a));`,
    `CREATE TABLE p (a integer); ${index} CREATE TABLE c (a integer, FOREIGN KEY (a) REFERENCES p (a));`,
  ]) {
    const { plan, sql } = lowered(before, after);
    assert.deepEqual(fallbacks(sql), [warning]);
    assert.deepEqual(parts(sql).body, [
      "CREATE UNIQUE INDEX p_a ON public.p (a);",
      "ALTER TABLE public.c ADD CONSTRAINT c_a_fkey FOREIGN KEY (a) REFERENCES public.p (a);",
    ]);
    assert.equal(plan.steps, undefined);
  }
  // A created referencing table.
  const created = lowered(
    "CREATE TABLE p (a integer);",
    `CREATE TABLE p (a integer); ${index} CREATE TABLE c (a integer REFERENCES p (a));`,
  );
  assert.deepEqual(fallbacks(created.sql), [warning]);
  // A constraint on the same columns resolves the foreign key: the build stays concurrent.
  const constrained = lowered(
    "CREATE TABLE p (a integer UNIQUE);",
    `CREATE TABLE p (a integer UNIQUE); ${index} CREATE TABLE c (a integer REFERENCES p (a));`,
  );
  assert.deepEqual(fallbacks(constrained.sql), []);
  assert.deepEqual(parts(constrained.sql).steps, [
    "CREATE UNIQUE INDEX CONCURRENTLY p_a ON public.p (a);",
  ]);
});

const dropFallback = (
  title: string,
  beforeSql: string,
  afterSql: string,
  reason: string,
  resolutions?: Resolutions,
) =>
  test(`fallback: a drop stays inside when ${title}`, () => {
    const { plan, sql } = lowered(beforeSql, afterSql, resolutions);
    assert.ok(parts(sql).body.includes("DROP INDEX public.i;"), sql);
    assert.deepEqual(fallbacks(sql), [
      `index public.t.i is built in the migration transaction: ${reason}`,
    ]);
    assert.ok(!(plan.steps ?? []).some((step) => step._tag === "DropIndex"), sql);
  });

const indexed = "CREATE TABLE t (a integer, b integer); CREATE INDEX CONCURRENTLY i ON t (a);";

dropFallback(
  "a column it uses is dropped",
  indexed,
  "CREATE TABLE t (b integer);",
  "the migration drops column a, which it uses",
  { "public.t.a": { action: "drop" } },
);

dropFallback(
  "a column it uses is guarded and dropped",
  indexed,
  "CREATE TABLE t (b integer);",
  "the migration drops column a, which it uses",
  { "public.t.a": { action: "drop_if_empty" } },
);

dropFallback(
  "a column it uses is retyped",
  indexed,
  "CREATE TABLE t (a bigint, b integer);",
  "the migration retypes column a, which it uses",
);

const fn = (type: string) =>
  `CREATE FUNCTION f(a integer) RETURNS ${type} LANGUAGE sql IMMUTABLE AS $$ SELECT a $$;`;

dropFallback(
  "a function it calls is recreated",
  `${fn("integer")} CREATE TABLE t (a integer); CREATE INDEX CONCURRENTLY i ON t (f(a));`,
  `${fn("bigint")} CREATE TABLE t (a integer);`,
  "the migration drops or recreates function public.f(integer), which it calls",
);

dropFallback(
  "it reads a column retyped from an enum",
  "CREATE TYPE e AS ENUM ('x'); CREATE TABLE t (a integer, s e); CREATE INDEX CONCURRENTLY i ON t (a) WHERE s = 'x';",
  "CREATE TYPE e AS ENUM ('x'); CREATE TABLE t (a integer, s text);",
  "it reads a column that the migration retypes to or from an enum",
);

dropFallback(
  "the transaction creates a relation of its name",
  indexed,
  "CREATE TABLE t (a integer, b integer); CREATE TABLE i (a integer);",
  "the migration creates another relation named public.i in the transaction",
);

dropFallback(
  "the extension of its operator class is dropped",
  "CREATE EXTENSION pg_trgm; CREATE TABLE t (s text); CREATE INDEX CONCURRENTLY i ON t USING gin (s gin_trgm_ops);",
  "CREATE TABLE t (s text);",
  "the migration drops extension pg_trgm, which it uses",
);

dropFallback(
  "an added foreign key could depend on it",
  "CREATE TABLE t (a integer); CREATE UNIQUE INDEX CONCURRENTLY i ON t (a);",
  "CREATE TABLE t (a integer UNIQUE); CREATE TABLE c (a integer REFERENCES t (a));",
  "a foreign key added by the migration could depend on it before it is dropped",
);

const labels = (values: string) =>
  `CREATE TYPE e AS ENUM (${values}); CREATE TABLE t (a integer, s e);`;

test("an index built after COMMIT may use a label the migration adds; other uses may not", () => {
  const { sql } = lowered(
    labels("'x'"),
    `${labels("'x', 'y'")} CREATE INDEX CONCURRENTLY i ON t (a) WHERE s = 'y';`,
  );
  assert.deepEqual(parts(sql).body, ["ALTER TYPE public.e ADD VALUE 'y';"]);
  assert.match(parts(sql).steps[0]!, /^CREATE INDEX CONCURRENTLY i ON public\.t \(a\) WHERE /);

  for (const [after, object] of [
    [`${labels("'x', 'y'")} CREATE INDEX i ON t (a) WHERE s = 'y';`, "index public.i"],
    [
      `CREATE TYPE e AS ENUM ('x', 'y'); CREATE TABLE t (a integer, s e DEFAULT 'y');
       CREATE INDEX CONCURRENTLY i ON t (a) WHERE s = 'y';`,
      "default of public.t.s",
    ],
  ] as const) {
    const from = modelOf(labels("'x'"));
    const to = modelOf(after);
    const result = Effect.runSync(Effect.result(lowerMigration(upMigration(from, to), from, to)));
    assert.ok(Result.isFailure(result) && result.failure instanceof MigrationPlanError, after);
    assert.deepEqual(
      result.failure.diagnostics.map((item) => item.code),
      ["NewEnumValueUsed"],
    );
    assert.ok(result.failure.message.includes(`(${object})`), result.failure.message);
  }
});

test("down plans drop the up's builds concurrently and rebuild its drops concurrently", () => {
  const before = modelOf(`${orders} CREATE INDEX CONCURRENTLY old ON orders (status);`);
  const after = modelOf(`${orders} CREATE INDEX CONCURRENTLY new ON orders (ref);`);
  const down = downMigration(upMigration(before, after));
  assert.ok(typeof down !== "string", String(down));
  assert.equal(
    run(down, after, before).sql,
    [
      stepsComment,
      "BEGIN;",
      "COMMIT;",
      "DROP INDEX CONCURRENTLY public.new;",
      "CREATE INDEX CONCURRENTLY old ON public.orders (status);",
    ].join("\n"),
  );
});
