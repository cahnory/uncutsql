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

test("an index that PostgreSQL clones onto a new partition is refused until partitioned indexes", () => {
  assert.deepEqual(
    codesOf(
      `${parent}; CREATE INDEX p_b ON p (b); ${child("c1", "1")}`,
      `${parent}; CREATE INDEX p_b ON p (b); ${child("c1", "1")}; ${child("c2", "2")}`,
    ),
    ["UnsupportedTableOption"],
  );
});
