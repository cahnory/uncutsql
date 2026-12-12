// Trigger migrations of ADR 0027 Decision 4: phases 2c and 12a and the rules that recreate a kept
// trigger. Native execution of the same plans lives in `tests/native.test.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseSchema, MigrationDecision } from "@uncutsql/core";

import { encodeMigration, lowerMigration, MigrationPlanError } from "../src/index.ts";
import { downMigration, modelOf, upMigration } from "./workflow.ts";
import type { Resolutions } from "./workflow.ts";

const scriptOf = (before: DatabaseSchema, after: DatabaseSchema, resolutions?: Resolutions) =>
  Effect.runSync(
    Effect.flatMap(
      lowerMigration(upMigration(before, after, resolutions), before, after),
      encodeMigration,
    ),
  );

/** The statements of a script, without the envelope and warnings. */
const statements = (text: string): readonly string[] =>
  text
    .split(/(?<=;)\n/)
    .filter((item) => item !== "BEGIN;" && item !== "COMMIT;" && !item.startsWith("--"));

const statementsOf = (
  beforeSql: string,
  afterSql: string,
  resolutions?: Resolutions,
): readonly string[] => statements(scriptOf(modelOf(beforeSql), modelOf(afterSql), resolutions));

/** The trigger statements of a script. */
const triggersOf = (lines: readonly string[]): readonly string[] =>
  lines.filter((line) => /^(CREATE (CONSTRAINT )?TRIGGER|DROP TRIGGER)/.test(line));

/** Asserts that the statements starting with each prefix appear in this order. */
const assertOrder = (lines: readonly string[], prefixes: readonly string[]) => {
  const positions = prefixes.map((prefix) => {
    const index = lines.findIndex((line) => line.startsWith(prefix));
    assert.ok(index >= 0, `${prefix} in\n${lines.join("\n")}`);
    return index;
  });
  assert.deepEqual(
    positions,
    positions.toSorted((left, right) => left - right),
    lines.join("\n"),
  );
};

const touch =
  "CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';";
const table = "CREATE TABLE t (id integer, a integer, b integer);";
const base = `${touch} ${table}`;
const on = (name: string, head = "BEFORE UPDATE ON t FOR EACH ROW", call = "touch()") =>
  `CREATE TRIGGER ${name} ${head} EXECUTE FUNCTION ${call};`;
const drop: MigrationDecision["resolution"] = { action: "drop" };

test("added and removed triggers: drops early, creates last, by target then name", () => {
  const lines = statementsOf(
    `${base} ${on("old")}`,
    `${base} CREATE TABLE u (a integer); ${on("z")} ${on("a")} ${on("m", "BEFORE INSERT ON u")}`,
  );
  assert.deepEqual(
    triggersOf(lines).map((line) => line.split(" ").slice(0, 3).join(" ")),
    ["DROP TRIGGER old", "CREATE TRIGGER a", "CREATE TRIGGER z", "CREATE TRIGGER m"],
  );
  assert.equal(lines[0], "DROP TRIGGER old ON public.t;");
  assert.match(
    triggersOf(lines)[1]!,
    /^CREATE TRIGGER a BEFORE UPDATE ON public\.t FOR EACH ROW EXECUTE FUNCTION public\.touch\(\);$/,
  );
  assertOrder(lines, ["DROP TRIGGER old", "CREATE TABLE", "CREATE TRIGGER a"]);
});

test("a changed trigger is dropped and created, never replaced", () => {
  const lines = statementsOf(
    `${base} ${on("x")}`,
    `${base} ${on("x", "AFTER UPDATE ON t FOR EACH ROW")}`,
  );
  assert.deepEqual(lines, [
    "DROP TRIGGER x ON public.t;",
    "CREATE TRIGGER x AFTER UPDATE ON public.t FOR EACH ROW EXECUTE FUNCTION public.touch();",
  ]);
});

test("a changed constraint trigger", () => {
  const head = (deferral: string) =>
    `CREATE CONSTRAINT TRIGGER c AFTER INSERT ON t ${deferral} FOR EACH ROW EXECUTE FUNCTION touch();`;
  const lines = statementsOf(
    `${base} ${head("DEFERRABLE")}`,
    `${base} ${head("INITIALLY DEFERRED")}`,
  );
  assert.equal(lines.length, 2);
  assert.equal(lines[0], "DROP TRIGGER c ON public.t;");
  assert.match(lines[1]!, /^CREATE CONSTRAINT TRIGGER c .*INITIALLY DEFERRED/);
});

test("a trigger equal modulo a table or a column rename stays in place", () => {
  const trigger = (relation: string, column: string) =>
    on(
      "x",
      "BEFORE UPDATE OF " +
        column +
        " ON " +
        relation +
        " FOR EACH ROW WHEN (new." +
        column +
        " > 0)",
    );
  const column = scriptOf(
    modelOf(base + " " + trigger("t", "a")),
    modelOf(touch + " CREATE TABLE t (id integer, c integer, b integer); " + trigger("t", "c")),
    { "public.t.a": { action: "rename", target: "c" } },
  );
  assert.match(column, /RENAME COLUMN a TO c/);
  assert.doesNotMatch(column, /TRIGGER x/);
  const renamed = scriptOf(
    modelOf(base + " " + trigger("t", "a")),
    modelOf(touch + " CREATE TABLE s (id integer, a integer, b integer); " + trigger("s", "a")),
    { "public.t": { action: "rename", target: "s" } },
  );
  assert.match(renamed, /RENAME TO s/);
  assert.doesNotMatch(renamed, /TRIGGER x/);
});

test("rule 3: a retyped column named by UPDATE OF or WHEN recreates the trigger", () => {
  const triggers = `${on("of", "BEFORE UPDATE OF a ON t FOR EACH ROW")}
    ${on("whenever", "BEFORE UPDATE ON t FOR EACH ROW WHEN (old.a > 0)")}
    ${on("other", "BEFORE UPDATE OF b ON t FOR EACH ROW")}`;
  const lines = statementsOf(
    `${base} ${triggers}`,
    `${touch} CREATE TABLE t (id integer, a bigint, b integer); ${triggers}`,
  );
  assert.deepEqual(
    triggersOf(lines).map((line) => line.split(" ").slice(0, 3).join(" ")),
    ["DROP TRIGGER of", "DROP TRIGGER whenever", "CREATE TRIGGER of", "CREATE TRIGGER whenever"],
  );
  assertOrder(lines, ["DROP TRIGGER whenever", "ALTER TABLE", "CREATE TRIGGER of"]);
});

test("rule 3: a dropped column named by a changed trigger is dropped after the trigger", () => {
  const lines = statementsOf(
    `${base} ${on("x", "BEFORE UPDATE OF a ON t FOR EACH ROW")}`,
    `${touch} CREATE TABLE t (id integer, b integer); ${on("x", "BEFORE UPDATE OF b ON t FOR EACH ROW")}`,
    { "public.t.a": drop },
  );
  assertOrder(lines, ["DROP TRIGGER x", "ALTER TABLE public.t DROP COLUMN a", "CREATE TRIGGER x"]);
});

test("rule 4: recreated and removed functions recreate the triggers that execute or call them", () => {
  const check = (type: string) =>
    `CREATE FUNCTION positive(a integer) RETURNS ${type} LANGUAGE sql AS 'SELECT NULL::${type}';`;
  const when = on("w", "BEFORE UPDATE ON t FOR EACH ROW WHEN (positive(new.a) IS NULL)");
  const recreated = statementsOf(
    `${base} ${check("boolean")} ${when}`,
    `${base} ${check("integer")} ${when}`,
  );
  assertOrder(recreated, [
    "DROP TRIGGER w",
    "DROP FUNCTION public.positive",
    "CREATE FUNCTION public.positive",
    "CREATE TRIGGER w",
  ]);
  // A WHEN call that resolves to a remaining overload after one is removed.
  const overload = (type: string) =>
    `CREATE FUNCTION pick(a ${type}) RETURNS boolean LANGUAGE sql AS 'SELECT true';`;
  const calls = on("o", "BEFORE UPDATE ON t FOR EACH ROW WHEN (pick(new.a))");
  const removed = statementsOf(
    `${base} ${overload("integer")} ${overload("bigint")} ${calls}`,
    `${base} ${overload("bigint")} ${calls}`,
    { "public.pick": drop },
  );
  assertOrder(removed, ["DROP TRIGGER o", "DROP FUNCTION public.pick", "CREATE TRIGGER o"]);
  // The executed function moves: a removal and an addition, with a changed trigger.
  const moved = statementsOf(
    base + " " + on("x"),
    touch.replace("touch()", "other()") + " " + table + " " + on("x", undefined, "other()"),
    { "public.touch": drop },
  );
  assertOrder(moved, ["DROP TRIGGER x", "DROP FUNCTION public.touch", "CREATE TRIGGER x"]);
});

test("a function replaced in place keeps its triggers and names none as rebuilt", () => {
  const text = scriptOf(
    modelOf(`${base} ${on("x")}`),
    modelOf(`${base.replace("RETURN NEW", "RETURN OLD")} ${on("x")}`),
  );
  assert.match(text, /CREATE OR REPLACE FUNCTION/);
  assert.doesNotMatch(text, /(DROP|CREATE) (CONSTRAINT )?TRIGGER|WARNING/);
});

test("rule 5: a view that phase 3 drops recreates its triggers", () => {
  const trigger = on("i", "INSTEAD OF INSERT ON v FOR EACH ROW");
  const lines = statementsOf(
    `${base} CREATE VIEW v AS SELECT a FROM t; ${trigger}`,
    `${base} CREATE VIEW v AS SELECT b AS a FROM t; ${trigger}`,
  );
  assertOrder(lines, ["DROP TRIGGER i", "DROP VIEW", "CREATE VIEW", "CREATE TRIGGER i"]);
});

test("rule 6: the triggers of a dropped table are dropped explicitly, before it", () => {
  const lines = statementsOf(`${base} ${on("x")}`, touch, { "public.t": drop });
  assert.deepEqual(lines, ["DROP TRIGGER x ON public.t;", "DROP TABLE public.t;"]);
});

test("a statement trigger survives a table replaced by a view of the same name", () => {
  const trigger = on("s", "AFTER INSERT ON x");
  const lines = statementsOf(
    `${base} CREATE TABLE x (a integer); ${trigger}`,
    `${base} CREATE VIEW x AS SELECT a FROM t; ${trigger}`,
    { "public.x": drop },
  );
  assertOrder(lines, ["DROP TRIGGER s", "DROP TABLE", "CREATE VIEW", "CREATE TRIGGER s"]);
});

test("down migrations apply the same rules to the reversed models", () => {
  const of = (column: string) => on("of", "BEFORE UPDATE OF " + column + " ON t FOR EACH ROW");
  const before = modelOf(base + " " + of("a"));
  const after = modelOf(
    touch +
      " CREATE TABLE t (id integer, a integer, b integer, c integer); " +
      of("c") +
      on("added"),
  );
  const down = downMigration(upMigration(before, after));
  assert.ok(typeof down !== "string", String(down));
  const lines = statements(
    Effect.runSync(Effect.flatMap(lowerMigration(down, after, before), encodeMigration)),
  );
  assert.deepEqual(
    triggersOf(lines).map((line) => line.split(" ").slice(0, 3).join(" ")),
    ["DROP TRIGGER added", "DROP TRIGGER of", "CREATE TRIGGER of"],
  );
  assertOrder(lines, [
    "DROP TRIGGER of",
    "ALTER TABLE public.t DROP COLUMN c",
    "CREATE TRIGGER of",
  ]);
});

test("UnsupportedTrigger names a JSON-restored trigger outside the subset", () => {
  const before = modelOf(base);
  const trigger = modelOf(`${base} ${on("x")}`).triggers![0]!;
  const definition = trigger.definition as Record<string, never>;
  const { scope: _scope, ...unscoped } = trigger;
  for (const [broken, message] of [
    [
      { ...trigger, definition: { ...definition, disabled: true } },
      /unsupported by PostgreSQL: disabled/,
    ],
    // A state is `disabled`, `replica` or `always`.
    [{ ...trigger, definition: { ...definition, enabled: false } }, /malformed definition/],
    [{ ...trigger, definition: { ...definition, level: "table" } }, /malformed definition/],
    [unscoped, /scope "target"/],
  ] as const) {
    const after = { ...before, triggers: [broken] } as unknown as DatabaseSchema;
    const result = Effect.runSync(
      Effect.result(lowerMigration(upMigration(before, after), before, after)),
    );
    assert.ok(Result.isFailure(result));
    assert.ok(result.failure instanceof MigrationPlanError);
    assert.deepEqual(
      result.failure.diagnostics.map((item) => item.code),
      ["UnsupportedTrigger"],
    );
    assert.match(result.failure.message, message);
  }
});
