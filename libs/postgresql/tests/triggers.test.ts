// ADR 0027 Decisions 2 and 3: the trigger model, its diagnostics, function resolution, the
// canonical statements, dependents and renames. PostgreSQL's side is in native.test.ts.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import { functionKey, triggerKey } from "@uncutsql/core";
import type { DatabaseSchema } from "@uncutsql/core";

import {
  createTrigger,
  fromDatabaseSchema,
  functionDependents,
  schema,
  toDatabaseSchema,
} from "../src/index.ts";
import type { Statement } from "../src/index.ts";
import { applyRenames } from "../src/migration/canonical.ts";
import { resolvedTableKey } from "../src/migration/names.ts";
import { extensionCatalog } from "../src/model/extensions/catalog.ts";
import { trivia } from "../src/tokens.ts";
import { rejectedTriggers, triggerSetup } from "./fixtures/trigger-cases.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const documents = document(schema, trivia);
const parse = (sql: string) => run(documents.decode(sql));
const convert = (sql: string): DatabaseSchema => run(toDatabaseSchema(parse(sql)));
const diagnostics = (statements: readonly Statement[]) => {
  const result = run(Effect.result(toDatabaseSchema(statements)));
  assert.ok(Result.isFailure(result));
  return result.failure.diagnostics;
};
const restore = (model: DatabaseSchema): DatabaseSchema => JSON.parse(JSON.stringify(model));
const written = (model: DatabaseSchema): readonly Statement[] =>
  run(fromDatabaseSchema(restore(model)));
const triggerTexts = (model: DatabaseSchema): readonly string[] =>
  written(model).flatMap((item) =>
    item._tag === "CreateTrigger" ? [run(createTrigger.encode(item))] : [],
  );
const definitions = (model: DatabaseSchema) =>
  Object.fromEntries((model.triggers ?? []).map((item) => [item.name, item.definition]));
const byKey = (model: DatabaseSchema) =>
  (model.triggers ?? []).toSorted((left, right) => (triggerKey(left) < triggerKey(right) ? -1 : 1));

const f = "CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';";
const table = `${f} CREATE TABLE t (a integer, b integer);`;

test("a trigger's model is scoped to its target and omits PostgreSQL's defaults", () => {
  const model = convert(`${table}
    CREATE TRIGGER plain BEFORE INSERT ON t EXECUTE PROCEDURE f();
    CREATE TRIGGER whole BEFORE UPDATE OF b, a OR DELETE ON t FOR ROW
      WHEN (OLD.a > 0) EXECUTE FUNCTION public.f(42, 0042, 1.50, ident, NULL, TRUE, "Q", 'x');
    CREATE TRIGGER moved AFTER UPDATE ON t REFERENCING NEW TABLE n OLD TABLE AS o
      EXECUTE FUNCTION f();
    CREATE CONSTRAINT TRIGGER c AFTER INSERT ON t INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION f();
    CREATE CONSTRAINT TRIGGER d AFTER INSERT ON t NOT DEFERRABLE FOR EACH ROW EXECUTE FUNCTION f();`);
  const call = { name: "f", schema: "public" };
  assert.deepEqual(model.triggers![0], {
    definition: { events: ["insert"], function: call, timing: "before" },
    identity: { name: "plain", schema: "public" },
    name: "plain",
    scope: "target",
    target: { name: "t", schema: "public" },
  });
  assert.deepEqual(definitions(model)["whole"], {
    arguments: ["42", "42", "1.50", "ident", "null", "true", "Q", "x"],
    columns: ["b", "a"],
    events: ["delete", "update"],
    function: call,
    level: "row",
    timing: "before",
    when: {
      _tag: "BinaryExpression",
      left: { _tag: "ColumnReference", column: "a", table: "old" },
      operator: ">",
      right: { _tag: "NumericLiteral", value: "0" },
    },
  });
  assert.deepEqual(definitions(model)["moved"], {
    events: ["update"],
    function: call,
    newTable: "n",
    oldTable: "o",
    timing: "after",
  });
  assert.deepEqual(definitions(model)["c"]!["constraint" as never], {
    deferrable: true,
    initiallyDeferred: true,
  });
  assert.deepEqual(definitions(model)["d"]!["constraint" as never], {});
});

test("canonical statements: pg_dump's shape, after everything else, by target and name", () => {
  const model = convert(`${table}
    CREATE TABLE u (a integer);
    CREATE VIEW v AS SELECT a FROM t;
    CREATE TRIGGER z INSTEAD OF INSERT ON v FOR ROW EXECUTE FUNCTION f(1);
    CREATE TRIGGER b BEFORE INSERT ON u EXECUTE FUNCTION f();
    CREATE TRIGGER b BEFORE UPDATE OR INSERT ON t FOR EACH ROW
      EXECUTE FUNCTION pg_catalog.suppress_redundant_updates_trigger();
    CREATE CONSTRAINT TRIGGER "B" AFTER INSERT ON t FOR EACH ROW EXECUTE FUNCTION f();`);
  assert.deepEqual(triggerTexts(model), [
    'CREATE CONSTRAINT TRIGGER "B" AFTER INSERT ON public.t NOT DEFERRABLE INITIALLY IMMEDIATE FOR EACH ROW EXECUTE FUNCTION public.f()',
    "CREATE TRIGGER b BEFORE INSERT OR UPDATE ON public.t FOR EACH ROW EXECUTE FUNCTION suppress_redundant_updates_trigger()",
    "CREATE TRIGGER b BEFORE INSERT ON public.u FOR EACH STATEMENT EXECUTE FUNCTION public.f()",
    "CREATE TRIGGER z INSTEAD OF INSERT ON public.v FOR EACH ROW EXECUTE FUNCTION public.f('1')",
  ]);
  const statements = written(model);
  assert.deepEqual(
    statements.slice(-4).map((item) => item._tag),
    Array.from({ length: 4 }, () => "CreateTrigger"),
  );
});

test("a built-in function is written pg_catalog.f when public declares its name", () => {
  const model = convert(`CREATE FUNCTION suppress_redundant_updates_trigger(a integer)
      RETURNS integer LANGUAGE sql AS 'SELECT 1';
    CREATE TABLE t (a integer);
    CREATE TRIGGER x BEFORE UPDATE ON t FOR ROW
      EXECUTE FUNCTION pg_catalog.suppress_redundant_updates_trigger();`);
  assert.match(
    triggerTexts(model)[0]!,
    /EXECUTE FUNCTION pg_catalog\.suppress_redundant_updates_trigger\(\)$/,
  );
});

const fixtures = new URL("./fixtures/schema/valid-triggers/", import.meta.url);

for (const file of globSync("*.sql", { cwd: fixtures })
  .filter((name) => !name.endsWith(".setup.sql"))
  .toSorted()) {
  test(`${file}: the model of its written statements equals the model`, () => {
    const model = convert(readFileSync(new URL(file, fixtures), "utf8"));
    assert.ok(model.triggers!.length > 0);
    const restored = convert(run(documents.encode(written(model))));
    assert.deepEqual(byKey(restored), byKey(model));
    assert.deepEqual(triggerTexts(restored), triggerTexts(model));
  });
}

for (const { code, message, sql } of rejectedTriggers) {
  test(`${code}: ${sql}`, () => {
    const found = diagnostics(parse(`${triggerSetup}${sql}`));
    assert.ok(
      found.some((item) => item.code === code && item.message.includes(message)),
      JSON.stringify(found.map((item) => [item.code, item.message])),
    );
  });
}

test("column problems name the column, and each diagnostic is on the target", () => {
  const found = diagnostics(
    parse(`${table} CREATE TRIGGER x BEFORE UPDATE OF z ON t EXECUTE FUNCTION f();`),
  );
  assert.deepEqual(
    found.map(({ code, column, table: on }) => ({ code, column, on })),
    [{ code: "UndeclaredColumn", column: "z", on: { name: "t", schema: "public" } }],
  );
});

test("a trigger on an external table is refused, declared before or after", () => {
  const external = "DECLARE EXTERNAL TABLE auth.users (id integer);";
  const trigger = "CREATE TRIGGER x BEFORE INSERT ON auth.users EXECUTE FUNCTION f();";
  for (const sql of [`${f} ${external} ${trigger}`, `${f} ${trigger} ${external}`]) {
    assert.deepEqual(
      diagnostics(parse(sql)).map((item) => item.code),
      ["ExternalTriggerTarget"],
    );
  }
});

test("a sequence cannot have triggers, and long names are refused", () => {
  assert.deepEqual(
    diagnostics(
      parse(`${f} CREATE SEQUENCE s; CREATE TRIGGER x BEFORE INSERT ON s EXECUTE FUNCTION f();`),
    ).map((item) => item.code),
    ["InvalidTrigger"],
  );
  assert.deepEqual(
    diagnostics(
      parse(`${table} CREATE TRIGGER ${"x".repeat(64)} BEFORE INSERT ON t EXECUTE FUNCTION f();`),
    ).map((item) => item.code),
    ["NameTooLong"],
  );
});

test("a subquery in WHEN is refused, and so is a parameter", () => {
  const statements = parse(
    `${table} CREATE TRIGGER x BEFORE INSERT ON t FOR ROW WHEN (new.a > 0) EXECUTE FUNCTION f();`,
  );
  const select = parse("CREATE VIEW w AS SELECT 1;")[0]!;
  assert.ok(select._tag === "CreateView");
  const trigger = statements.at(-1)!;
  assert.ok(trigger._tag === "CreateTrigger");
  assert.deepEqual(
    diagnostics([
      ...statements.slice(0, -1),
      { ...trigger, when: { _tag: "ExistsExpression", query: select.query } },
    ]).map((item) => item.message),
    ["Trigger x on public.t: a subquery cannot be used in WHEN"],
  );
  assert.deepEqual(
    diagnostics(
      parse(`${table} CREATE TRIGGER x BEFORE INSERT ON t FOR ROW WHEN ($1) EXECUTE FUNCTION f();`),
    ).map((item) => item.message),
    ["there is no parameter $1"],
  );
});

test("OR REPLACE replaces in every document; a plain duplicate is DuplicateTrigger", () => {
  const model = convert(`${table} CREATE TABLE u (a integer);
    CREATE TRIGGER x BEFORE INSERT OR DELETE ON t EXECUTE FUNCTION f();
    CREATE OR REPLACE TRIGGER x BEFORE DELETE OR INSERT ON public.t FOR STATEMENT
      EXECUTE PROCEDURE public.f();
    CREATE TRIGGER x BEFORE INSERT ON u EXECUTE FUNCTION f();`);
  assert.deepEqual(
    model.triggers!.map((item) => item.target.name),
    ["t", "u"],
  );
  // A different definition replaces too, and the state goes back to `origin`.
  const replaced = convert(`${table} CREATE TRIGGER x BEFORE INSERT ON t EXECUTE FUNCTION f();
    ALTER TABLE t DISABLE TRIGGER x;
    COMMENT ON TRIGGER x ON t IS 'kept';
    CREATE OR REPLACE TRIGGER x AFTER UPDATE ON t EXECUTE FUNCTION f();`).triggers!;
  assert.equal(replaced.length, 1);
  assert.deepEqual(replaced[0]!.definition, {
    events: ["update"],
    function: { name: "f", schema: "public" },
    timing: "after",
  });
  assert.equal(replaced[0]!.comment, "kept");
  assert.deepEqual(
    diagnostics(
      parse(`${table} CREATE TRIGGER x BEFORE INSERT ON t EXECUTE FUNCTION f();
        CREATE TRIGGER x AFTER INSERT ON t EXECUTE FUNCTION f();`),
    ).map((item) => [item.code, item.message]),
    [["DuplicateTrigger", 'Trigger x on public.t: trigger "x" for relation "t" already exists']],
  );
  // A constraint trigger is not replaced, and cannot be created with OR REPLACE.
  assert.deepEqual(
    diagnostics(
      parse(`${table} CREATE CONSTRAINT TRIGGER x AFTER INSERT ON t FOR EACH ROW EXECUTE FUNCTION f();
        CREATE OR REPLACE TRIGGER x AFTER INSERT ON t EXECUTE FUNCTION f();`),
    ).map((item) => [item.code, item.message]),
    [
      [
        "DuplicateTrigger",
        'Trigger x on public.t: trigger "x" for relation "t" is a constraint trigger',
      ],
    ],
  );
  // A clone given by a partitioned parent is not replaced either.
  assert.deepEqual(
    diagnostics(
      parse(`${f} CREATE TABLE p (a integer) PARTITION BY RANGE (a);
        CREATE TABLE p1 PARTITION OF p FOR VALUES FROM (0) TO (10);
        CREATE TRIGGER x AFTER INSERT ON p FOR EACH ROW EXECUTE FUNCTION f();
        CREATE OR REPLACE TRIGGER x AFTER INSERT ON p1 FOR EACH ROW EXECUTE FUNCTION f();`),
    ).map((item) => [item.code, item.message]),
    [
      [
        "DuplicateTrigger",
        'Trigger x on public.p1: trigger "x" for relation "p1" is an internal or a child trigger',
      ],
    ],
  );
});

test("a constraint trigger cannot take a derived or later constraint name", () => {
  for (const [name, extra] of [
    ["t_pkey", ""],
    ["later", "ALTER TABLE t ADD CONSTRAINT later CHECK (a > 0);"],
  ]) {
    assert.deepEqual(
      diagnostics(
        parse(`${f} CREATE TABLE t (a integer PRIMARY KEY);
          CREATE CONSTRAINT TRIGGER ${name} AFTER INSERT ON t FOR EACH ROW EXECUTE FUNCTION f(); ${extra}`),
      ).map((item) => item.code),
      ["DuplicateConstraintName"],
      name,
    );
  }
});

test("WHEN calls are qualified, and nextval is refused", () => {
  const model = convert(`${table}
    CREATE FUNCTION ok(a integer) RETURNS boolean LANGUAGE sql AS 'SELECT true';
    CREATE TRIGGER x BEFORE INSERT ON t FOR ROW WHEN (ok(new.a)) EXECUTE FUNCTION f();`);
  assert.equal((definitions(model)["x"] as { when: { schema: string } }).when.schema, "public");
  assert.deepEqual(
    diagnostics(
      parse(`${table} CREATE SEQUENCE s;
        CREATE TRIGGER x BEFORE INSERT ON t FOR ROW WHEN (nextval('s') > 0) EXECUTE FUNCTION f();`),
    ).map((item) => item.code),
    ["UnsupportedSequenceFunction"],
  );
});

test("no catalog extension provides a trigger function", () => {
  const found = extensionCatalog.flatMap((entry) =>
    entry.functions.filter((fn) => fn.result === "trigger"),
  );
  assert.deepEqual(found, []);
});

test("functionDependents lists the executed function and the WHEN calls", () => {
  const model = convert(`${table}
    CREATE FUNCTION ok(a integer) RETURNS boolean LANGUAGE sql AS 'SELECT true';
    CREATE TRIGGER x BEFORE INSERT ON t FOR ROW WHEN (ok(new.a) AND ok(new.b)) EXECUTE FUNCTION f();
    CREATE TRIGGER y BEFORE UPDATE ON t FOR ROW EXECUTE FUNCTION suppress_redundant_updates_trigger();`);
  const dependents = functionDependents(model);
  const entry = { identity: { name: "t", schema: "public" }, kind: "trigger", trigger: "x" };
  assert.deepEqual(
    model.functions!.map((fn) => dependents.get(functionKey(fn))),
    [[entry], [entry]],
  );
  assert.equal(dependents.size, 2);
});

test("applyRenames renames trigger targets, UPDATE OF columns and OLD and NEW references", () => {
  const model = convert(`${table}
    CREATE TRIGGER x BEFORE UPDATE OF a, b ON t FOR ROW WHEN (old.a > new.b) EXECUTE FUNCTION f();`);
  const key = resolvedTableKey({ name: "t", schema: "public" });
  const renamed = applyRenames(model, {
    columns: new Map([[key, new Map([["a", "z"]])]]),
    tables: new Map([[key, { name: "s", schema: "public" }]]),
  });
  const expected = convert(`${f} CREATE TABLE s (z integer, b integer);
    CREATE TRIGGER x BEFORE UPDATE OF z, b ON s FOR ROW WHEN (old.z > new.b) EXECUTE FUNCTION f();`);
  assert.deepEqual(renamed.triggers, expected.triggers);
});

test("fromDatabaseSchema refuses a trigger value PostgreSQL does not represent", () => {
  const model = convert(`${table} CREATE TRIGGER x BEFORE UPDATE ON t EXECUTE FUNCTION f();`);
  const trigger = model.triggers![0]!;
  const definition = trigger.definition as Record<string, unknown>;
  for (const changed of [
    { ...trigger, scope: undefined },
    { ...trigger, identity: { name: "x", schema: "other" } },
    { ...trigger, definition: { ...definition, extra: true } },
    { ...trigger, definition: { ...definition, events: ["update", "insert"] } },
    { ...trigger, definition: { ...definition, level: "statement" } },
    { ...trigger, definition: { ...definition, columns: [] } },
    { ...trigger, definition: { ...definition, arguments: [] } },
    { ...trigger, definition: { ...definition, constraint: { deferrable: false } } },
    { ...trigger, definition: { ...definition, timing: "during" } },
  ]) {
    const result = run(
      Effect.result(fromDatabaseSchema(restore({ ...model, triggers: [changed as never] }))),
    );
    assert.ok(Result.isFailure(result), JSON.stringify(changed));
  }
});
