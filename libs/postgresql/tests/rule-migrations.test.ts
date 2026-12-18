// Rules in a migration (ADR 0061 Decision 2.5, PGO-09-6): what `generate` writes and in which
// order. The fixtures `migrations-driver-pending/rule-*` run natively, up and down.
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

const tables = "CREATE TABLE t (id integer, a integer); CREATE TABLE log (id integer, a integer);";
const rule = (name: string, body = "NOTIFY n") =>
  `CREATE RULE ${name} AS ON INSERT TO t DO ALSO ${body};`;

test("a created rule is written after its relation and what it writes", () => {
  const lines = statementsOf(
    "",
    `${tables} ${rule("r", "INSERT INTO log (id, a) VALUES (NEW.id, NEW.a)")}`,
  );
  assert.deepEqual(
    lines.map((line) => line.split(" (")[0]),
    ["CREATE TABLE public.t", "CREATE TABLE public.log", lines[2]!.split(" (")[0]],
  );
  assert.match(
    lines[2]!,
    /^CREATE RULE r AS ON INSERT TO public\.t DO ALSO INSERT INTO public\.log/,
  );
});

test("a removed rule is dropped before the table it writes", () => {
  const before = `${tables} ${rule("r", "INSERT INTO log (id, a) VALUES (NEW.id, NEW.a)")}`;
  assert.deepEqual(statementsOf(before, "CREATE TABLE t (id integer, a integer);"), [
    "DROP RULE r ON public.t;",
    "DROP TABLE public.log;",
  ]);
});

test("a rule on a dropped table is written as nothing", () => {
  assert.deepEqual(
    statementsOf(`${tables} ${rule("r")}`, "CREATE TABLE log (id integer, a integer);"),
    ["DROP TABLE public.t;"],
  );
});

test("a changed rule is replaced, a changed state alone is ALTER TABLE", () => {
  assert.deepEqual(statementsOf(`${tables} ${rule("r")}`, `${tables} ${rule("r", "NOTIFY m")}`), [
    "CREATE OR REPLACE RULE r AS ON INSERT TO public.t DO ALSO NOTIFY m;",
  ]);
  const disabled = `${tables} ${rule("r")} ALTER TABLE t DISABLE RULE r;`;
  assert.deepEqual(statementsOf(`${tables} ${rule("r")}`, disabled), [
    "ALTER TABLE public.t DISABLE RULE r;",
  ]);
  assert.deepEqual(statementsOf(disabled, `${tables} ${rule("r")}`), [
    "ALTER TABLE public.t ENABLE RULE r;",
  ]);
  // `OR REPLACE` keeps the state, so a changed rule that becomes enabled gets its own statement.
  assert.deepEqual(statementsOf(disabled, `${tables} ${rule("r", "NOTIFY m")}`), [
    "CREATE OR REPLACE RULE r AS ON INSERT TO public.t DO ALSO NOTIFY m;",
    "ALTER TABLE public.t ENABLE RULE r;",
  ]);
});

test("a rule on a table that is dropped and replaced by another is written on the new one", () => {
  const lines = statementsOf(
    `${tables} ${rule("r")}`,
    "CREATE TABLE u (id integer, a integer); CREATE TABLE log (id integer, a integer); CREATE RULE r AS ON INSERT TO u DO ALSO NOTIFY n;",
  );
  assert.equal(
    lines.some((line) => line.startsWith("DROP RULE")),
    false,
  );
  assert.equal(lines.at(-1), "CREATE RULE r AS ON INSERT TO public.u DO ALSO NOTIFY n;");
});

test("the down migration of an added rule drops it", () => {
  assert.deepEqual(statementsOf(tables, `${tables} ${rule("r")}`, true), [
    "DROP RULE r ON public.t;",
  ]);
});

test("a view's rule is never written: the view's query is", () => {
  const lines = statementsOf(tables, `${tables} CREATE VIEW v AS SELECT id FROM t;`);
  assert.equal(
    lines.some((line) => /RULE/.test(line)),
    false,
  );
});
