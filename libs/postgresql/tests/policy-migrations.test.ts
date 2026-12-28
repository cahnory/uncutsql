// Policies in a migration (ADR 0061 Decision 2.5, PGO-10-4): what `generate` writes and in which
// order. The fixtures `migrations-driver-pending/policy-*` run natively, up and down.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { encodeMigration, lowerMigration } from "../src/index.ts";
import { modelOf, upMigration } from "./workflow.ts";
import type { Resolutions } from "./workflow.ts";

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

/** The up statements of a migration whose table renames are answered by `renames`. */
const renamedUpOf = (
  beforeSql: string,
  afterSql: string,
  renames: Resolutions,
): readonly string[] => {
  const before = modelOf(beforeSql);
  const after = modelOf(afterSql);
  return Effect.runSync(
    Effect.flatMap(
      lowerMigration(upMigration(before, after, renames), before, after),
      encodeMigration,
    ),
  )
    .split(/(?<=;)\n/)
    .filter((item) => item !== "BEGIN;" && item !== "COMMIT;" && !item.startsWith("--"));
};

const table = "CREATE TABLE t (id integer, a integer);";
const policy = (using = "id > 0", extra = "") => `CREATE POLICY p ON t ${extra} USING (${using});`;

test("a created policy is written after its table and its row security", () => {
  assert.deepEqual(
    statementsOf("", `${table} ALTER TABLE t ENABLE ROW LEVEL SECURITY; ${policy()}`),
    [
      "CREATE TABLE public.t (\n  id INTEGER,\n  a INTEGER\n);",
      "ALTER TABLE public.t ENABLE ROW LEVEL SECURITY;",
      "CREATE POLICY p ON public.t USING (id > 0);",
    ],
  );
});

test("a removed policy is dropped, and written as nothing with its table", () => {
  assert.deepEqual(statementsOf(`${table} ${policy()}`, table), ["DROP POLICY p ON public.t;"]);
  assert.deepEqual(statementsOf(`${table} ${policy()}`, ""), ["DROP TABLE public.t;"]);
});

test("a changed expression or role list is altered in place", () => {
  assert.deepEqual(statementsOf(`${table} ${policy()}`, `${table} ${policy("id > 1")}`), [
    "ALTER POLICY p ON public.t USING (id > 1);",
  ]);
  assert.deepEqual(
    statementsOf(`${table} ${policy("id > 0", "TO CURRENT_USER")}`, `${table} ${policy()}`),
    ["ALTER POLICY p ON public.t TO PUBLIC;"],
  );
});

test("what ALTER POLICY cannot change is dropped and created", () => {
  const dropped = ["DROP POLICY p ON public.t;"];
  assert.deepEqual(
    statementsOf(`${table} ${policy()}`, `${table} ${policy("id > 0", "FOR SELECT")}`),
    [...dropped, "CREATE POLICY p ON public.t FOR SELECT USING (id > 0);"],
  );
  assert.deepEqual(
    statementsOf(`${table} ${policy()}`, `${table} ${policy("id > 0", "AS RESTRICTIVE")}`),
    [...dropped, "CREATE POLICY p ON public.t AS RESTRICTIVE USING (id > 0);"],
  );
  assert.deepEqual(
    statementsOf(
      `${table} ${policy("id > 0", "FOR UPDATE").replace(")", ") WITH CHECK (id > 0)")}`,
      `${table} ${policy("id > 0", "FOR UPDATE")}`,
    ),
    [...dropped, "CREATE POLICY p ON public.t FOR UPDATE USING (id > 0);"],
  );
});

test("a policy that reads a dropped column is dropped before it and created after", () => {
  const lines = statementsOf(
    `${table} ${policy("a > 0")}`,
    "CREATE TABLE t (id integer); CREATE POLICY p ON t USING (id > 0);",
  );
  assert.equal(lines[0], "DROP POLICY p ON public.t;");
  assert.equal(lines.at(-1), "CREATE POLICY p ON public.t USING (id > 0);");
});

test("a policy follows a table rename when a column it reads is retyped", () => {
  assert.deepEqual(
    renamedUpOf(
      `${table} ${policy("a > 0")}`,
      "CREATE TABLE u (id integer, a bigint); CREATE POLICY p ON u USING (a > 0);",
      { "public.t": { action: "rename", target: "u" } },
    ),
    [
      "DROP POLICY p ON public.t;",
      "ALTER TABLE public.t RENAME TO u;",
      "ALTER TABLE public.u ALTER COLUMN a TYPE BIGINT USING a::BIGINT;",
      "CREATE POLICY p ON public.u USING (a > 0);",
    ],
  );
});

test("a schema without policies writes none", () => {
  assert.equal(
    statementsOf("", table).some((line) => /POLICY/.test(line)),
    false,
  );
});
