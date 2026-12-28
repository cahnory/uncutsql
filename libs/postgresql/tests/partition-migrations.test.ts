// `generate` for partition trees (ADR 0056 Decisions 6.1, 6.2, 6.4 and 6.5, PGT-08-10). Native
// execution of the same plans lives in the `partition-*` fixtures of `tests/native.test.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { encodeMigration, lowerMigration } from "../src/index.ts";
import { modelOf, upMigration } from "./workflow.ts";

const parent = "CREATE TABLE p (a integer NOT NULL, b text) PARTITION BY LIST (a)";
const child = (name: string, values: string) =>
  `CREATE TABLE ${name} PARTITION OF p FOR VALUES IN (${values})`;

const lowered = (before: string, after: string) => {
  const from = modelOf(before);
  const to = modelOf(after);
  return Effect.runSync(
    Effect.result(
      Effect.flatMap(lowerMigration(upMigration(from, to), from, to), (plan) =>
        Effect.map(encodeMigration(plan), (script) => ({ plan, script })),
      ),
    ),
  );
};

const succeeded = (before: string, after: string) => {
  const result = lowered(before, after);
  assert.ok(Result.isSuccess(result), JSON.stringify(result));
  return result.success;
};

const codesOf = (before: string, after: string): readonly string[] => {
  const result = lowered(before, after);
  assert.ok(Result.isFailure(result), `${before} -> ${after}`);
  return (result.failure as { diagnostics: readonly { code: string }[] }).diagnostics.map(
    (item) => item.code,
  );
};

test("a new partition is written with PARTITION OF and only its local part", () => {
  const { script } = succeeded(
    `${parent}; ${child("c1", "1")}`,
    `${parent}; ${child("c1", "1")}; ${child("c2", "2")}`,
  );
  assert.ok(script.includes("CREATE TABLE public.c2 PARTITION OF public.p FOR VALUES IN (2);"));
  assert.ok(!script.includes("DETACH") && !script.includes("ATTACH"), script);
});

test("a changed bound is DETACH, ATTACH and a RowsMayFail warning naming the partition", () => {
  const { plan, script } = succeeded(
    `${parent}; ${child("c1", "1")}`,
    `${parent}; ${child("c1", "1, 3")}`,
  );
  assert.ok(script.indexOf("DETACH PARTITION public.c1") < script.indexOf("ATTACH PARTITION"));
  assert.ok(script.includes("ATTACH PARTITION public.c1 FOR VALUES IN (1, 3)"), script);
  const warning = plan.warnings.find((item) => item.code === "RowsMayFail");
  assert.ok(warning?.message.includes("public.c1") && warning.message.includes("IN (1, 3)"));
});

test("a regular table that becomes a partition is attached, and the reverse is detached", () => {
  const regular = "CREATE TABLE c1 (a integer NOT NULL, b text)";
  const attached = succeeded(`${parent}; ${regular}`, `${parent}; ${child("c1", "1")}`).script;
  assert.ok(attached.includes("ATTACH PARTITION public.c1 FOR VALUES IN (1)"), attached);
  const detached = succeeded(`${parent}; ${child("c1", "1")}`, `${parent}; ${regular}`);
  assert.ok(detached.script.includes("DETACH PARTITION public.c1"));
  assert.equal(detached.plan.warnings.filter((item) => item.code === "RowsMayFail").length, 0);
});

test("a change of the parent is written on the parent only", () => {
  const { script } = succeeded(
    `${parent}; ${child("c1", "1")}`,
    `${parent.replace("b text", "b text, c integer, CONSTRAINT pos CHECK (a > 0)")}; ${child("c1", "1")}`,
  );
  assert.ok(script.includes("ALTER TABLE public.p ADD COLUMN c INTEGER"), script);
  assert.ok(!script.includes("public.c1"), script);
});

test("a partition column order that ATTACH cannot reach is UnsupportedColumnPosition", () => {
  assert.ok(
    codesOf(
      `${parent}; CREATE TABLE c1 (b text, a integer NOT NULL)`,
      `${parent}; ${child("c1", "1")}`,
    ).includes("UnsupportedColumnPosition"),
  );
});

test("a change of strategy or key stays UnsupportedTableOption", () => {
  assert.ok(
    codesOf(
      `${parent}; ${child("c1", "1")}`,
      `CREATE TABLE p (a integer NOT NULL, b text) PARTITION BY RANGE (a)`,
    ).includes("UnsupportedTableOption"),
  );
});

// Partitioned indexes (ADR 0056 Decision 6.6, PGT-08-11). Native execution: the
// `partition-index-*` and `partition-primary-key` fixtures of `tests/native.test.ts`.
const two = `${parent}; ${child("c1", "1")}; ${child("c2", "2")}`;

test("an index with derived partition index names is one CREATE INDEX on the parent", () => {
  const { script } = succeeded(two, `${two}; CREATE INDEX p_b ON p (b)`);
  assert.ok(script.includes("CREATE INDEX p_b ON public.p (b);"), script);
  assert.ok(!script.includes("ONLY") && !script.includes("ATTACH"), script);
});

test("partition indexes with other names are ON ONLY, one CREATE INDEX each and ATTACH", () => {
  const { script } = succeeded(
    two,
    `${two}; CREATE INDEX p_b ON ONLY p (b); CREATE INDEX x1 ON c1 (b); CREATE INDEX x2 ON c2 (b);
     ALTER INDEX p_b ATTACH PARTITION x1; ALTER INDEX p_b ATTACH PARTITION x2`,
  );
  assert.ok(script.includes("CREATE INDEX p_b ON ONLY public.p (b);"), script);
  assert.ok(script.includes("CREATE INDEX x1 ON public.c1 (b);"), script);
  assert.ok(script.includes("ALTER INDEX public.p_b ATTACH PARTITION public.x2;"), script);
  assert.ok(script.indexOf("CREATE INDEX x2") < script.indexOf("ATTACH PARTITION public.x1"));
});

test("a kept partition index that becomes attached is ATTACH PARTITION alone", () => {
  const before = `${two}; CREATE INDEX p_b ON ONLY p (b); CREATE INDEX x1 ON c1 (b)`;
  const { script } = succeeded(before, `${before}; ALTER INDEX p_b ATTACH PARTITION x1`);
  assert.ok(script.includes("ALTER INDEX public.p_b ATTACH PARTITION public.x1;"), script);
  assert.ok(!script.includes("CREATE INDEX") && !script.includes("DROP INDEX"), script);
});

test("a dropped parent index drops its partition indexes with one DROP INDEX", () => {
  const { script } = succeeded(`${two}; CREATE INDEX p_b ON p (b)`, two);
  assert.equal(script.match(/DROP INDEX/g)?.length, 1, script);
  assert.ok(script.includes("DROP INDEX public.p_b;"), script);
});

test("a rebuilt parent index is rebuilt through the parent", () => {
  const { script } = succeeded(
    `${two}; CREATE INDEX p_b ON p (b)`,
    `${two}; CREATE INDEX p_b ON p (b DESC)`,
  );
  assert.ok(script.includes("DROP INDEX public.p_b;"), script);
  assert.ok(script.includes("CREATE INDEX p_b ON public.p (b DESC);"), script);
  assert.equal(script.match(/CREATE INDEX/g)?.length, 1, script);
});

test("a new partition of an indexed parent is left to PARTITION OF", () => {
  const indexed = `${two}; CREATE INDEX p_b ON p (b)`;
  const { script } = succeeded(indexed, `${indexed}; ${child("c3", "3")}`);
  assert.ok(script.includes("CREATE TABLE public.c3 PARTITION OF public.p"), script);
  assert.ok(!script.includes("CREATE INDEX") && !script.includes("ATTACH"), script);
});

test("an attached index cannot be dropped or detached alone", () => {
  const attached = `${two}; CREATE INDEX p_b ON ONLY p (b); CREATE INDEX x1 ON c1 (b); ALTER INDEX p_b ATTACH PARTITION x1`;
  assert.deepEqual(codesOf(attached, `${two}; CREATE INDEX p_b ON ONLY p (b)`), [
    "UnsupportedTableOption",
  ]);
  assert.deepEqual(
    codesOf(attached, `${two}; CREATE INDEX p_b ON ONLY p (b); CREATE INDEX x1 ON c1 (b)`),
    ["UnsupportedTableOption"],
  );
});

test("a rebound partition keeps its indexes: DETACH and ATTACH only", () => {
  const indexed = `${parent}; CREATE INDEX p_b ON p (b); `;
  const { script } = succeeded(`${indexed}${child("c1", "1")}`, `${indexed}${child("c1", "1, 5")}`);
  assert.ok(script.includes("DETACH PARTITION public.c1;"), script);
  assert.ok(script.includes("ATTACH PARTITION public.c1 FOR VALUES IN (1, 5);"), script);
  assert.ok(!script.includes("INDEX"), script);
});

test("a primary key added to a partitioned table is written on the parent only", () => {
  const { script } = succeeded(
    `${parent}; ${child("c1", "1")}`,
    `${parent.replace("b text", "b text, PRIMARY KEY (a)")}; ${child("c1", "1")}`,
  );
  assert.ok(script.includes("ALTER TABLE public.p ADD CONSTRAINT p_pkey PRIMARY KEY (a)"), script);
  assert.ok(!script.includes("c1_pkey"), script);
});

test("a new partition in pg_default under a parent with a tablespace says so", () => {
  const placed = `DECLARE EXTERNAL TABLESPACE fast; ${parent} TABLESPACE fast`;
  const inherited = modelOf(`${placed}; ${child("c1", "1")}`);
  assert.equal(
    inherited.tables.find((table) => table.name === "c1")?.options["postgresql:tablespace"],
    "fast",
  );
  const { script } = succeeded(placed, `${placed}; ${child("c1", "1")} TABLESPACE pg_default`);
  assert.ok(
    script.includes("PARTITION OF public.p FOR VALUES IN (1) TABLESPACE pg_default;"),
    script,
  );
});
