// Trigger migrations of ADR 0027 Decision 4: phases 2c and 12a and the rules that recreate a kept
// trigger. Native execution of the same plans lives in `tests/native.test.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseSchema, MigrationDecision } from "@uncutsql/core";

import { encodeMigration, lowerMigration, MigrationPlanError } from "../src/index.ts";
import { mapTableConstraints, withConstraintState } from "../src/model/trigger-states.ts";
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
    `${base} CREATE VIEW v AS SELECT b AS c FROM t; ${trigger}`,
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

// Trigger states (ADR 0056 Decision 8.4).

const keys = `${base} CREATE TABLE p (id integer PRIMARY KEY, code integer, UNIQUE (code) DEFERRABLE);
  CREATE TABLE c (id integer PRIMARY KEY, p_id integer REFERENCES p (id));`;
const stateLines = (lines: readonly string[]) => lines.filter((line) => /TRIGGER/.test(line));

test("a state alone changes the trigger in place, never by drop and create", () => {
  const lines = statementsOf(
    `${base} ${on("x")} ${on("y", "AFTER INSERT ON t FOR EACH ROW")} ${on("z", "AFTER DELETE ON t FOR EACH ROW")}`,
    `${base} ${on("x")} ${on("y", "AFTER INSERT ON t FOR EACH ROW")} ${on("z", "AFTER DELETE ON t FOR EACH ROW")}
     ALTER TABLE t DISABLE TRIGGER x; ALTER TABLE t ENABLE REPLICA TRIGGER y; ALTER TABLE t ENABLE ALWAYS TRIGGER z;`,
  );
  assert.deepEqual(lines, [
    "ALTER TABLE public.t DISABLE TRIGGER x;",
    "ALTER TABLE public.t ENABLE REPLICA TRIGGER y;",
    "ALTER TABLE public.t ENABLE ALWAYS TRIGGER z;",
  ]);
  // A state that returns to `origin` is written too.
  assert.deepEqual(
    statementsOf(`${base} ${on("x")} ALTER TABLE t DISABLE TRIGGER x;`, `${base} ${on("x")}`),
    ["ALTER TABLE public.t ENABLE TRIGGER USER;"],
  );
});

test("one state for every user trigger of a table is written as USER", () => {
  const triggers = `${base} ${on("x")} ${on("y", "AFTER INSERT ON t FOR EACH ROW")}`;
  assert.deepEqual(statementsOf(triggers, `${triggers} ALTER TABLE t DISABLE TRIGGER USER;`), [
    "ALTER TABLE public.t DISABLE TRIGGER USER;",
  ]);
  assert.deepEqual(statementsOf(`${triggers} ALTER TABLE t DISABLE TRIGGER USER;`, triggers), [
    "ALTER TABLE public.t ENABLE TRIGGER USER;",
  ]);
});

test("a recreated or new trigger gets its state after its creation", () => {
  const lines = statementsOf(
    `${base} ${on("x")}`,
    `${base} ${on("x", "BEFORE INSERT ON t FOR EACH ROW")} ${on("y", "AFTER INSERT ON t FOR EACH ROW")}
     ALTER TABLE t DISABLE TRIGGER x; ALTER TABLE t ENABLE ALWAYS TRIGGER y;`,
  );
  assertOrder(lines, [
    "DROP TRIGGER x",
    "CREATE TRIGGER x",
    "CREATE TRIGGER y",
    "ALTER TABLE public.t DISABLE TRIGGER x",
    "ALTER TABLE public.t ENABLE ALWAYS TRIGGER y",
  ]);
  // A recreated trigger starts in `origin` again, so the state it kept must be written again.
  assert.deepEqual(
    stateLines(
      statementsOf(
        `${base} ${on("x")} ALTER TABLE t DISABLE TRIGGER x;`,
        `${base} ${on("x", "BEFORE INSERT ON t FOR EACH ROW")} ALTER TABLE t DISABLE TRIGGER x;`,
      ),
    ),
    [
      "DROP TRIGGER x ON public.t;",
      "CREATE TRIGGER x BEFORE INSERT ON public.t FOR EACH ROW EXECUTE FUNCTION public.touch();",
      "ALTER TABLE public.t DISABLE TRIGGER USER;",
    ],
  );
});

test("a constraint state alone never rebuilds the constraint", () => {
  assert.deepEqual(
    statementsOf(
      keys,
      `${keys} ALTER TABLE p DISABLE TRIGGER ALL; ALTER TABLE c DISABLE TRIGGER ALL;`,
    ),
    ["ALTER TABLE public.p DISABLE TRIGGER ALL;", "ALTER TABLE public.c DISABLE TRIGGER ALL;"],
  );
  assert.deepEqual(
    statementsOf(
      `${keys} ALTER TABLE p DISABLE TRIGGER ALL; ALTER TABLE c DISABLE TRIGGER ALL;`,
      keys,
    ),
    ["ALTER TABLE public.p ENABLE TRIGGER ALL;", "ALTER TABLE public.c ENABLE TRIGGER ALL;"],
  );
});

test("TRIGGER ALL follows the foreign key it covers, then the user triggers are restored", () => {
  const states = "ALTER TABLE p DISABLE TRIGGER ALL; ALTER TABLE c DISABLE TRIGGER ALL;";
  const lines = statementsOf(
    `${base} CREATE TABLE p (id integer PRIMARY KEY); CREATE TABLE c (id integer, p_id integer); ${on("x", "BEFORE UPDATE ON c FOR EACH ROW")}`,
    `${base} CREATE TABLE p (id integer PRIMARY KEY); CREATE TABLE c (id integer, p_id integer REFERENCES p (id)); ${on("x", "BEFORE UPDATE ON c FOR EACH ROW")}
     ${states} ALTER TABLE c ENABLE TRIGGER x;`,
  );
  assert.deepEqual(stateLines(lines), [
    "ALTER TABLE public.p DISABLE TRIGGER ALL;",
    "ALTER TABLE public.c DISABLE TRIGGER ALL;",
    "ALTER TABLE public.c ENABLE TRIGGER USER;",
  ]);
  assertOrder(lines, [
    "ALTER TABLE public.c ADD CONSTRAINT",
    "ALTER TABLE public.p DISABLE TRIGGER ALL",
    "ALTER TABLE public.c DISABLE TRIGGER ALL",
    "ALTER TABLE public.c ENABLE TRIGGER USER",
  ]);
});

test("a retype that rebuilds a foreign key or a deferrable key writes the state again", () => {
  const states = "ALTER TABLE p DISABLE TRIGGER ALL; ALTER TABLE c DISABLE TRIGGER ALL;";
  const retyped = keys
    .replace("id integer PRIMARY KEY, code", "id bigint PRIMARY KEY, code")
    .replace("p_id integer", "p_id bigint");
  const lines = statementsOf(`${keys} ${states}`, `${retyped} ${states}`);
  assert.deepEqual(stateLines(lines), [
    "ALTER TABLE public.p DISABLE TRIGGER ALL;",
    "ALTER TABLE public.c DISABLE TRIGGER ALL;",
  ]);
  assertOrder(lines, [
    "ALTER TABLE public.c ADD CONSTRAINT",
    "ALTER TABLE public.p DISABLE TRIGGER ALL",
  ]);
  // A deferrable key whose column is retyped is rebuilt by PostgreSQL, so p is written alone.
  const code = statementsOf(
    `${keys} ALTER TABLE p DISABLE TRIGGER ALL;`,
    `${keys.replace("code integer", "code bigint")} ALTER TABLE p DISABLE TRIGGER ALL;`,
  );
  assert.deepEqual(stateLines(code), ["ALTER TABLE public.p DISABLE TRIGGER ALL;"]);
  // Other changes keep the states.
  assert.deepEqual(
    stateLines(
      statementsOf(
        `${keys} ${states}`,
        `${keys.replace("code integer", "code integer, extra integer")} ${states}`,
      ),
    ),
    [],
  );
});

test("the states of a down migration are written by the same rules", () => {
  const before = modelOf(
    `${keys} ALTER TABLE p DISABLE TRIGGER ALL; ALTER TABLE c DISABLE TRIGGER ALL;`,
  );
  const after = modelOf(keys);
  const down = downMigration(upMigration(after, before));
  assert.ok(typeof down !== "string", String(down));
  const lines = statements(
    Effect.runSync(Effect.flatMap(lowerMigration(down, before, after), encodeMigration)),
  );
  assert.deepEqual(stateLines(lines), [
    "ALTER TABLE public.p ENABLE TRIGGER ALL;",
    "ALTER TABLE public.c ENABLE TRIGGER ALL;",
  ]);
});

test("internal states that static SQL cannot write are UnreproducibleTriggerState", () => {
  const before = modelOf(keys);
  const plain = modelOf(keys);
  const withState = (key: string, state: "disabled" | "replica") =>
    ({
      ...plain,
      tables: plain.tables.map((table) =>
        mapTableConstraints(table, (item) =>
          item.kind === "ForeignKey" || item.kind === "References"
            ? withConstraintState(item, key, state)
            : item,
        ),
      ),
    }) as DatabaseSchema;
  for (const [after, message] of [
    // Table p holds the action side and the recheck trigger of its deferrable key: two modes.
    [
      withState("actionTriggers", "disabled"),
      /Table public\.p has internal .*unique constraint p_code_key: enabled.*\(action\): disabled/,
    ],
    [withState("checkTriggers", "replica"), /Table public\.c has .*\(check\): replica\)/],
  ] as const) {
    const result = Effect.runSync(
      Effect.result(lowerMigration(upMigration(before, after), before, after)),
    );
    assert.ok(Result.isFailure(result));
    assert.ok(result.failure instanceof MigrationPlanError);
    assert.deepEqual(
      result.failure.diagnostics.map((item) => item.code),
      ["UnreproducibleTriggerState"],
    );
    assert.match(result.failure.message, message);
    assert.match(result.failure.message, /hand-written migration/);
  }
  // The check side alone is the only internal trigger of c, so `ALL` writes it.
  assert.deepEqual(stateLines(statementsOf(keys, `${keys} ALTER TABLE c DISABLE TRIGGER ALL;`)), [
    "ALTER TABLE public.c DISABLE TRIGGER ALL;",
  ]);
  // The mode `replica` is never written for an internal trigger, even on every side.
  const both = {
    ...plain,
    tables: plain.tables.map((table) =>
      mapTableConstraints(table, (item) =>
        item.kind === "ForeignKey" || item.kind === "References"
          ? withConstraintState(
              withConstraintState(item, "checkTriggers", "replica"),
              "actionTriggers",
              "replica",
            )
          : item,
      ),
    ),
  } as DatabaseSchema;
  const result = Effect.runSync(
    Effect.result(lowerMigration(upMigration(before, both), before, both)),
  );
  assert.ok(Result.isFailure(result));
  assert.match(result.failure.message, /replica/);
  // Mixed states that the migration does not write are no refusal.
  const mixed = withState("checkTriggers", "disabled");
  assert.deepEqual(statementsOf(keys, keys), []);
  assert.deepEqual(
    Effect.runSync(lowerMigration(upMigration(mixed, mixed), mixed, mixed)).operations,
    [],
  );
});

test("a constraint trigger changes with its FROM, and DEPENDS ON EXTENSION follows the create", () => {
  const constraintOf = (from: string) =>
    `CREATE CONSTRAINT TRIGGER k AFTER INSERT ON t ${from} FOR EACH ROW EXECUTE FUNCTION touch();`;
  const tables = `${base} CREATE TABLE u (a integer); CREATE TABLE v (a integer);`;
  assert.deepEqual(
    triggersOf(
      statementsOf(`${tables} ${constraintOf("FROM u")}`, `${tables} ${constraintOf("FROM v")}`),
    ),
    [
      "DROP TRIGGER k ON public.t;",
      "CREATE CONSTRAINT TRIGGER k AFTER INSERT ON public.t FROM public.v NOT DEFERRABLE INITIALLY IMMEDIATE FOR EACH ROW EXECUTE FUNCTION public.touch();",
    ],
  );
  // The table of FROM is dropped: the trigger goes first, as the engine would take it silently.
  const dropped = statementsOf(
    `${tables} ${constraintOf("FROM u")}`,
    `${base} CREATE TABLE v (a integer);`,
    {
      "public.u": drop,
    },
  );
  assertOrder(dropped, ["DROP TRIGGER k", "DROP TABLE"]);
  const depends = `ALTER TRIGGER a ON t DEPENDS ON EXTENSION plpgsql;`;
  const lines = statementsOf(`${base} ${on("a")}`, `${base} ${on("a")} ${depends}`);
  assert.deepEqual(
    lines.filter((line) => /TRIGGER/.test(line)),
    [
      "DROP TRIGGER a ON public.t;",
      "CREATE TRIGGER a BEFORE UPDATE ON public.t FOR EACH ROW EXECUTE FUNCTION public.touch();",
      "ALTER TRIGGER a ON public.t DEPENDS ON EXTENSION plpgsql;",
    ],
  );
  assert.deepEqual(
    triggersOf(statementsOf(`${base} ${on("a")} ${depends}`, `${base} ${on("a")} ${depends}`)),
    [],
  );
});
