// ENABLE | DISABLE [REPLICA | ALWAYS] TRIGGER name | ALL | USER (ADR 0056 Decision 8.4, PGT-04):
// parse and print, the states in the model, replay, write-back and costs. The native tests check
// the same forms against pg_trigger (`tests/native/trigger-state.ts`).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import { renameSiteAt, renameSpans } from "@uncutsql/core";
import type { DatabaseSchema } from "@uncutsql/core";

import { dialect, fromDatabaseSchema, languageService, schema } from "../src/index.ts";
import type { AlterTable } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const documentCodec = document(schema, trivia);
const { analyze } = languageService;

const replay = (sql: string) =>
  Effect.runSync(
    Effect.result(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast))),
  );

const modelOf = (sql: string): DatabaseSchema => {
  const result = replay(sql);
  assert.ok(
    Result.isSuccess(result),
    `${sql}: ${String(Result.isFailure(result) && result.failure)}`,
  );
  return result.success;
};

const diagnostics = (sql: string) => {
  const result = replay(sql);
  assert.ok(Result.isFailure(result), `${sql} replays`);
  return (
    result.failure as { diagnostics: readonly { code: string; message: string }[] }
  ).diagnostics.map(({ code, message }) => `${code}: ${message}`);
};

const roundTrip = (sql: string, expected = sql) => {
  const value = Effect.runSync(documentCodec.decode(sql));
  const printed = Effect.runSync(documentCodec.encode(value));
  assert.equal(printed.trim().replace(/;$/, ""), expected);
  assert.deepEqual(Effect.runSync(documentCodec.decode(printed)), value);
  return value[0] as AlterTable;
};

/** The model with its triggers by name: they are written by target. */
const sorted = (model: DatabaseSchema): DatabaseSchema => ({
  ...model,
  triggers: (model.triggers ?? []).toSorted((left, right) => left.name.localeCompare(right.name)),
});

/** The SQL the model of `sql` writes back, through JSON as a restored model is. */
const written = (sql: string) =>
  Effect.runSync(
    Effect.flatMap(
      fromDatabaseSchema(JSON.parse(JSON.stringify(modelOf(sql)))),
      documentCodec.encode,
    ),
  );

const writeError = (model: DatabaseSchema) =>
  Effect.runSync(Effect.flip(fromDatabaseSchema(model))) as { message: string };

const base = `CREATE TABLE p (id integer PRIMARY KEY, u integer UNIQUE DEFERRABLE);
CREATE TABLE c (id integer PRIMARY KEY, p integer REFERENCES p (id), d integer, UNIQUE (d) DEFERRABLE);
CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
CREATE TRIGGER a BEFORE INSERT ON c FOR EACH ROW EXECUTE FUNCTION f();
CREATE TRIGGER b BEFORE INSERT ON p FOR EACH ROW EXECUTE FUNCTION f();
`;

/** The states of the model of `base` and `sql`, by place. */
const statesOf = (sql: string) => {
  const model = modelOf(`${base}${sql}`);
  const table = (name: string) => model.tables.find((item) => item.name === name)!;
  const constraint = (name: string, kind: string) =>
    [...table(name).columns.flatMap((column) => column.constraints), ...table(name).constraints]
      .filter((item) => item.kind === kind)
      .map((item) => ({
        action: item.properties["actionTriggers"],
        check: item.properties["checkTriggers"],
        recheck: item.properties["recheckTrigger"],
      }));
  return {
    cFk: [...constraint("c", "References"), ...constraint("c", "ForeignKey")][0]!,
    cUnique: constraint("c", "Unique")[0]!,
    pUnique: constraint("p", "Unique")[0]!,
    triggers: Object.fromEntries(
      (model.triggers ?? []).map((item) => [
        item.name,
        (item.definition as { enabled?: string }).enabled,
      ]),
    ),
  };
};

test("the forms parse to typed nodes and print canonically", () => {
  const tagged = (sql: string, expected = sql) => roundTrip(sql, expected).actions;
  assert.deepEqual(tagged("ALTER TABLE t ENABLE TRIGGER x"), [
    { _tag: "SetTriggerState", mode: "ORIGIN", trigger: { name: "x" } },
  ]);
  assert.deepEqual(tagged("ALTER TABLE t DISABLE TRIGGER x"), [
    { _tag: "SetTriggerState", mode: "DISABLED", trigger: { name: "x" } },
  ]);
  assert.deepEqual(tagged("ALTER TABLE t ENABLE REPLICA TRIGGER x"), [
    { _tag: "SetTriggerState", mode: "REPLICA", trigger: { name: "x" } },
  ]);
  assert.deepEqual(tagged("ALTER TABLE t ENABLE ALWAYS TRIGGER x"), [
    { _tag: "SetTriggerState", mode: "ALWAYS", trigger: { name: "x" } },
  ]);
  assert.deepEqual(tagged("alter table t enable trigger all", "ALTER TABLE t ENABLE TRIGGER ALL"), [
    { _tag: "SetTriggerState", mode: "ORIGIN", trigger: "ALL" },
  ]);
  assert.deepEqual(tagged("ALTER TABLE t DISABLE TRIGGER USER"), [
    { _tag: "SetTriggerState", mode: "DISABLED", trigger: "USER" },
  ]);
  assert.deepEqual(tagged("ALTER TABLE t ENABLE TRIGGER USER, DISABLE TRIGGER ALL").length, 2);
  assert.deepEqual(tagged("ALTER TABLE ONLY s.t ENABLE TRIGGER x"), [
    { _tag: "SetTriggerState", mode: "ORIGIN", trigger: { name: "x" } },
  ]);
});

test("there is no SYSTEM selector, and a quoted ALL or USER is a name", () => {
  assert.deepEqual(roundTrip("ALTER TABLE t DISABLE TRIGGER system").actions, [
    { _tag: "SetTriggerState", mode: "DISABLED", trigger: { name: "system" } },
  ]);
  assert.deepEqual(roundTrip('ALTER TABLE t DISABLE TRIGGER "ALL"').actions, [
    { _tag: "SetTriggerState", mode: "DISABLED", trigger: { name: "ALL" } },
  ]);
  assert.deepEqual(roundTrip('ALTER TABLE t ENABLE TRIGGER "USER"').actions, [
    { _tag: "SetTriggerState", mode: "ORIGIN", trigger: { name: "USER" } },
  ]);
});

test("ALL and USER follow a plain ENABLE or DISABLE only, as in PostgreSQL's grammar", () => {
  for (const sql of [
    "ALTER TABLE t ENABLE REPLICA TRIGGER ALL",
    "ALTER TABLE t ENABLE ALWAYS TRIGGER USER",
    "ALTER TABLE t ENABLE TRIGGER",
    "ALTER TABLE t DISABLE REPLICA TRIGGER x",
  ]) {
    assert.ok(Result.isFailure(Effect.runSync(Effect.result(documentCodec.decode(sql)))), sql);
  }
});

test("a user trigger holds its state as the enabled key, absent for origin", () => {
  assert.deepEqual(statesOf("").triggers, { a: undefined, b: undefined });
  assert.deepEqual(statesOf("ALTER TABLE c DISABLE TRIGGER a").triggers, {
    a: "disabled",
    b: undefined,
  });
  assert.deepEqual(statesOf("ALTER TABLE p ENABLE REPLICA TRIGGER b").triggers.b, "replica");
  assert.deepEqual(statesOf("ALTER TABLE p ENABLE ALWAYS TRIGGER b").triggers.b, "always");
  assert.deepEqual(
    statesOf("ALTER TABLE p DISABLE TRIGGER b; ALTER TABLE p ENABLE TRIGGER b").triggers.b,
    undefined,
  );
});

test("ALL and USER reach exactly the sets of Decision 8.4", () => {
  const none = { action: undefined, check: undefined, recheck: undefined };
  const untouched = statesOf("");
  assert.deepEqual(untouched.cFk, none);
  assert.deepEqual(untouched.pUnique, none);

  // `ALL` on the referencing table: its user triggers, the check side of its foreign keys and its
  // deferrable keys. The action side lives on the referenced table.
  const onChild = statesOf("ALTER TABLE c DISABLE TRIGGER ALL");
  assert.deepEqual(onChild.triggers, { a: "disabled", b: undefined });
  assert.deepEqual(onChild.cFk, { ...none, check: "disabled" });
  assert.deepEqual(onChild.cUnique, { ...none, recheck: "disabled" });
  assert.deepEqual(onChild.pUnique, none);

  // `ALL` on the referenced table: the action side of the foreign keys that reference it.
  const onParent = statesOf("ALTER TABLE p DISABLE TRIGGER ALL");
  assert.deepEqual(onParent.triggers, { a: undefined, b: "disabled" });
  assert.deepEqual(onParent.cFk, { ...none, action: "disabled" });
  assert.deepEqual(onParent.pUnique, { ...none, recheck: "disabled" });
  assert.deepEqual(onParent.cUnique, none);

  // `USER` reaches the user triggers only.
  const user = statesOf("ALTER TABLE c DISABLE TRIGGER USER");
  assert.deepEqual(user.triggers, { a: "disabled", b: undefined });
  assert.deepEqual(user.cFk, none);
  assert.deepEqual(user.cUnique, none);

  // `ALL` back to origin removes the keys.
  const back = statesOf("ALTER TABLE c DISABLE TRIGGER ALL; ALTER TABLE c ENABLE TRIGGER ALL");
  assert.deepEqual(back.cFk, none);
  assert.deepEqual(back.triggers, { a: undefined, b: undefined });
});

test("a self-referencing foreign key has both sides on its table", () => {
  const model = modelOf(
    "CREATE TABLE t (id integer PRIMARY KEY, up integer REFERENCES t (id)); ALTER TABLE t DISABLE TRIGGER ALL",
  );
  const [item] = model.tables[0]!.columns[1]!.constraints;
  assert.deepEqual(
    [item!.properties["checkTriggers"], item!.properties["actionTriggers"]],
    ["disabled", "disabled"],
  );
});

test("a name is a user trigger of the table; a missing one is UndeclaredTrigger", () => {
  assert.deepEqual(diagnostics(`${base}ALTER TABLE p DISABLE TRIGGER a`), [
    'UndeclaredTrigger: ALTER TABLE public.p DISABLE TRIGGER a: trigger "a" for table "p" does not exist',
  ]);
  assert.deepEqual(diagnostics(`${base}ALTER TABLE p DISABLE TRIGGER system`), [
    'UndeclaredTrigger: ALTER TABLE public.p DISABLE TRIGGER system: trigger "system" for table "p" does not exist',
  ]);
  // A quoted ALL is a name, and a declared trigger of that name resolves.
  assert.deepEqual(diagnostics(`${base}ALTER TABLE p DISABLE TRIGGER "ALL"`).length, 1);
  assert.equal(
    statesOf(
      `CREATE TRIGGER "ALL" BEFORE INSERT ON p FOR EACH ROW EXECUTE FUNCTION f(); ALTER TABLE p DISABLE TRIGGER "ALL"`,
    ).triggers["ALL"],
    "disabled",
  );
  // The statement is all or none: the state before it stays.
  assert.deepEqual(diagnostics(`${base}ALTER TABLE c DISABLE TRIGGER a, DISABLE TRIGGER nope`), [
    'UndeclaredTrigger: ALTER TABLE public.c DISABLE TRIGGER nope: trigger "nope" for table "c" does not exist',
  ]);
  assert.deepEqual(diagnostics(`ALTER TABLE nope DISABLE TRIGGER ALL`).length, 1);
});

test("an internal trigger name is UnreproducibleTriggerState and names the table and trigger", () => {
  for (const name of [
    "RI_ConstraintTrigger_a_16400",
    "RI_ConstraintTrigger_c_16401",
    "PK_ConstraintTrigger_16402",
    "Unique_ConstraintTrigger_16403",
  ]) {
    const [message] = diagnostics(`${base}ALTER TABLE c DISABLE TRIGGER "${name}"`);
    assert.match(message!, /^UnreproducibleTriggerState: /);
    assert.ok(message!.includes(`"${name}"`) && message!.includes("public.c"), message);
  }
  // A user trigger that has such a name resolves as a user trigger.
  assert.equal(
    statesOf(
      'CREATE TRIGGER "RI_ConstraintTrigger_a_1" BEFORE INSERT ON p FOR EACH ROW EXECUTE FUNCTION f(); ALTER TABLE p DISABLE TRIGGER "RI_ConstraintTrigger_a_1"',
    ).triggers["RI_ConstraintTrigger_a_1"],
    "disabled",
  );
  // A name that only looks alike, or an unquoted one that folds to lower case, is an ordinary
  // missing name.
  for (const name of [
    '"RI_ConstraintTrigger_x_1"',
    "RI_ConstraintTrigger_a_1",
    '"RI_ConstraintTrigger_a_"',
  ]) {
    assert.match(
      diagnostics(`${base}ALTER TABLE c DISABLE TRIGGER ${name}`)[0]!,
      /^UndeclaredTrigger/,
      name,
    );
  }
});

test("renames keep the states; new and re-created constraints start in origin mode", () => {
  const none = { action: undefined, check: undefined, recheck: undefined };
  const renamed = statesOf(
    `ALTER TABLE c DISABLE TRIGGER ALL; ALTER TABLE p DISABLE TRIGGER ALL;
ALTER TABLE c RENAME COLUMN p TO q; ALTER TABLE c RENAME CONSTRAINT c_p_fkey TO fk;
ALTER TABLE p RENAME COLUMN id TO key; ALTER TABLE c RENAME TO c2; ALTER TABLE c2 RENAME TO c;`,
  );
  assert.deepEqual(renamed.cFk, { ...none, action: "disabled", check: "disabled" });
  assert.deepEqual(renamed.cUnique, { ...none, recheck: "disabled" });
  assert.equal(renamed.triggers["a"], "disabled");

  // A foreign key added after `ALL` has enabled triggers: the table holds a mix.
  const added = modelOf(
    `${base}ALTER TABLE c DISABLE TRIGGER ALL; ALTER TABLE c ADD CONSTRAINT second FOREIGN KEY (d) REFERENCES p (id)`,
  );
  const second = added.tables
    .find((item) => item.name === "c")!
    .constraints.find((item) => item.properties["name"] === "second")!;
  assert.deepEqual(second.properties["checkTriggers"], undefined);
  // In one statement, the pass order adds the key before `ALL` runs.
  const together = modelOf(
    `${base}ALTER TABLE c DISABLE TRIGGER ALL, ADD CONSTRAINT second FOREIGN KEY (d) REFERENCES p (id)`,
  );
  assert.equal(
    together.tables
      .find((item) => item.name === "c")!
      .constraints.find((item) => item.properties["name"] === "second")!.properties[
      "checkTriggers"
    ],
    "disabled",
  );
  // Dropped and added again: origin mode.
  const again = statesOf(
    "ALTER TABLE c DISABLE TRIGGER ALL; ALTER TABLE c DROP CONSTRAINT c_p_fkey; ALTER TABLE c ADD FOREIGN KEY (p) REFERENCES p (id)",
  );
  assert.deepEqual(again.cFk, none);
});

test("CREATE OR REPLACE TRIGGER enables the trigger in origin mode again", () => {
  const states = statesOf(
    "ALTER TABLE c DISABLE TRIGGER a; CREATE OR REPLACE TRIGGER a BEFORE INSERT ON c FOR EACH ROW EXECUTE FUNCTION f()",
  );
  assert.equal(states.triggers["a"], undefined);
});

test("ALTER COLUMN TYPE re-creates the constraints that use the column", () => {
  const none = { action: undefined, check: undefined, recheck: undefined };
  const all = "ALTER TABLE c DISABLE TRIGGER ALL; ALTER TABLE p DISABLE TRIGGER ALL;";
  // The referencing column and the referenced one: both sides of the foreign key.
  assert.deepEqual(statesOf(`${all} ALTER TABLE c ALTER COLUMN p TYPE bigint`).cFk, none);
  assert.deepEqual(statesOf(`${all} ALTER TABLE p ALTER COLUMN id TYPE bigint`).cFk, none);
  // A deferrable key on the column.
  const key = statesOf(`${all} ALTER TABLE c ALTER COLUMN d TYPE bigint`);
  assert.deepEqual(key.cUnique, none);
  assert.deepEqual(key.cFk, { ...none, action: "disabled", check: "disabled" });
  assert.deepEqual(key.pUnique, { ...none, recheck: "disabled" });
  // An unrelated column leaves every state.
  const other = statesOf(`${all} ALTER TABLE p ALTER COLUMN u TYPE bigint`);
  assert.deepEqual(other.cFk, { ...none, action: "disabled", check: "disabled" });
  assert.deepEqual(other.pUnique, none);
  assert.deepEqual(other.triggers, { a: "disabled", b: "disabled" });
});

test("the trigger name is a use of the trigger in the language service", () => {
  const source = [
    "CREATE TABLE t (a int);",
    "CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS 'x';",
    "CREATE TRIGGER g AFTER INSERT ON t FOR EACH ROW EXECUTE FUNCTION f();",
    "ALTER TABLE t DISABLE TRIGGER g;",
    "ALTER TABLE t ENABLE TRIGGER ALL, ENABLE TRIGGER USER;",
  ].join("\n");
  const analysis = analyze(source);
  assert.deepEqual(analysis.diagnostics, []);
  // Renaming the trigger edits its uses in the statements that name it.
  const site = renameSiteAt(analysis, source.indexOf("g AFTER"));
  assert.ok(site);
  assert.deepEqual(
    renameSpans(site.key, analysis).map((span) => span.start),
    [source.indexOf("g AFTER"), source.indexOf("g;")],
  );
  // A trigger that no statement of the document declares may belong to another document.
  assert.deepEqual(
    analyze("CREATE TABLE t (a int);\nALTER TABLE t DISABLE TRIGGER nope;").diagnostics,
    [],
  );
  // One that the document declared and dropped is a failure at its statement.
  const dropped = analyze(
    [
      "CREATE TABLE t (a int);",
      "CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS 'x';",
      "CREATE TRIGGER g AFTER INSERT ON t FOR EACH ROW EXECUTE FUNCTION f();",
      "DROP TRIGGER g ON t;",
      "ALTER TABLE t DISABLE TRIGGER g;",
    ].join("\n"),
  );
  assert.equal(dropped.diagnostics.length, 1);
});

test("fromDatabaseSchema writes the states with ALL, then USER or the names", () => {
  const sql = `${base}ALTER TABLE c DISABLE TRIGGER ALL; ALTER TABLE p DISABLE TRIGGER ALL;`;
  const text = written(sql);
  assert.ok(text.includes("ALTER TABLE public.c DISABLE TRIGGER ALL;"), text);
  assert.ok(text.includes("ALTER TABLE public.p DISABLE TRIGGER ALL;"), text);
  // Every user trigger is disabled with the internal ones: no more is written.
  assert.ok(!text.includes("TRIGGER USER") && !text.includes("DISABLE TRIGGER a"), text);
  // The states read back as the model.
  assert.deepEqual(sorted(modelOf(text)), sorted(modelOf(sql)));

  // User triggers only: one USER when they share a state, by name otherwise.
  const users = written(`${base}ALTER TABLE c DISABLE TRIGGER USER`);
  assert.ok(users.includes("ALTER TABLE public.c DISABLE TRIGGER USER;"), users);
  const named = written(
    `${base}CREATE TRIGGER z BEFORE INSERT ON c FOR EACH ROW EXECUTE FUNCTION f(); ALTER TABLE c DISABLE TRIGGER z; ALTER TABLE c ENABLE ALWAYS TRIGGER a`,
  );
  assert.ok(named.includes("ALTER TABLE public.c ENABLE ALWAYS TRIGGER a;"), named);
  assert.ok(named.includes("ALTER TABLE public.c DISABLE TRIGGER z;"), named);
  assert.ok(!named.includes("USER"), named);

  // User triggers back to origin after `ALL`: USER when all of them are, by name otherwise.
  const restored = written(
    `${base}ALTER TABLE c DISABLE TRIGGER ALL; ALTER TABLE c ENABLE TRIGGER USER`,
  );
  assert.ok(restored.includes("ALTER TABLE public.c DISABLE TRIGGER ALL;"), restored);
  assert.ok(restored.includes("ALTER TABLE public.c ENABLE TRIGGER USER;"), restored);
  assert.deepEqual(
    sorted(modelOf(restored)),
    sorted(modelOf(`${base}ALTER TABLE c DISABLE TRIGGER ALL; ALTER TABLE c ENABLE TRIGGER USER`)),
  );

  // A model in origin mode writes no state statement.
  assert.ok(!written(base).includes("TRIGGER ALL"));
});

test("a model with mixed internal modes on one table is refused with the replay message", () => {
  const mixed = modelOf(
    `${base}ALTER TABLE c DISABLE TRIGGER ALL; ALTER TABLE c ADD CONSTRAINT second FOREIGN KEY (d) REFERENCES p (id)`,
  );
  const { message } = writeError(JSON.parse(JSON.stringify(mixed)) as DatabaseSchema);
  assert.match(
    message,
    /^Table public\.c has internal constraint triggers that static SQL cannot reproduce/,
  );
  assert.ok(
    message.includes("second") && message.includes("disabled") && message.includes("enabled"),
    message,
  );
  // A state that ALL cannot give is refused too.
  const replica = JSON.parse(JSON.stringify(modelOf(base))) as DatabaseSchema;
  const unique = replica.tables.find((item) => item.name === "p")!.columns[1]!.constraints[0]!;
  (unique.properties as Record<string, unknown>)["recheckTrigger"] = "replica";
  assert.match(writeError(replica).message, /cannot reproduce/);
});

test("a state on a constraint that has no such trigger does not read back", () => {
  const model = JSON.parse(
    JSON.stringify(modelOf("CREATE TABLE t (a integer UNIQUE)")),
  ) as DatabaseSchema;
  (model.tables[0]!.columns[0]!.constraints[0]!.properties as Record<string, unknown>)[
    "recheckTrigger"
  ] = "disabled";
  assert.ok("message" in writeError(model));
});

test("the lock is SHARE ROW EXCLUSIVE and nothing is scanned or rewritten", () => {
  const costs = Effect.runSync(
    Effect.flatMap(
      dialect.parse(
        `${base}ALTER TABLE c DISABLE TRIGGER ALL; ALTER TABLE p ENABLE ALWAYS TRIGGER b`,
      ),
      (ast) => dialect.toDataFlow!(ast),
    ),
  );
  const labels = costs
    .slice(-2)
    .map((flow) =>
      (flow.costs ?? []).map((item) => `${item._tag} ${"mode" in item ? item.mode : ""}`.trim()),
    );
  assert.deepEqual(labels, [["Lock SHARE ROW EXCLUSIVE"], ["Lock SHARE ROW EXCLUSIVE"]]);
});
