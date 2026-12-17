// ADR 0061 Decision 10.1: CONSTRAINT TRIGGER … FROM, whole-row OLD and NEW, ALTER TRIGGER and
// DROP TRIGGER options in replay and write-back. PostgreSQL's side is in native/triggers.ts.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema, schema, toDatabaseSchema } from "../src/index.ts";
import type { Statement } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const documents = document(schema, trivia);
const parse = (sql: string) => run(documents.decode(sql));
const convert = (sql: string): DatabaseSchema => run(toDatabaseSchema(parse(sql)));
const failures = (sql: string) => {
  const result = run(Effect.result(toDatabaseSchema(parse(sql))));
  assert.ok(Result.isFailure(result), sql);
  return result.failure.diagnostics.map((item) => [item.code, item.message]);
};
/** The model written as SQL and read again, which must be the same model. */
const roundTrip = (model: DatabaseSchema): string => {
  const statements: readonly Statement[] = run(
    fromDatabaseSchema(JSON.parse(JSON.stringify(model))),
  );
  const text = run(documents.encode(statements));
  assert.deepEqual(convert(text), model, text);
  return text;
};

const base = `CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
  CREATE TABLE t (a integer); CREATE TABLE u (a integer);`;
const constraint = (extra: string) =>
  `CREATE CONSTRAINT TRIGGER k AFTER INSERT ON t ${extra} FOR EACH ROW EXECUTE FUNCTION f();`;

test("a constraint trigger records the resolved relation of FROM", () => {
  const model = convert(`${base} CREATE SCHEMA s; CREATE TABLE s.w (a integer);
    ${constraint("FROM u INITIALLY DEFERRED DEFERRABLE")}
    CREATE CONSTRAINT TRIGGER k2 AFTER INSERT ON t FROM s.w FOR EACH ROW EXECUTE FUNCTION f();`);
  const [first, second] = model.triggers!;
  assert.deepEqual((first!.definition as Record<string, unknown>)["constraint"], {
    deferrable: true,
    from: { name: "u", schema: "public" },
    initiallyDeferred: true,
  });
  assert.deepEqual((second!.definition as Record<string, unknown>)["constraint"], {
    from: { name: "w", schema: "s" },
  });
  const text = roundTrip(model);
  assert.match(text, /ON public\.t FROM public\.u DEFERRABLE INITIALLY DEFERRED FOR EACH ROW/);
});

test("FROM names a declared relation", () => {
  assert.deepEqual(
    failures(`${base} ${constraint("FROM nope")}`).map(([code]) => code),
    ["UndeclaredTable"],
  );
});

test("dropping, renaming or moving the FROM table", () => {
  // PostgreSQL 18.7 (checked natively): the trigger goes with the table, with or without CASCADE.
  for (const drop of ["DROP TABLE u", "DROP TABLE u CASCADE"]) {
    const model = convert(
      `${base} ${constraint("FROM u")} COMMENT ON TRIGGER k ON t IS 'x'; ${drop};`,
    );
    assert.equal(model.triggers, undefined, drop);
  }
  const renamed = convert(`${base} CREATE SCHEMA s; ${constraint("FROM u")}
    ALTER TABLE u RENAME TO v; ALTER TABLE v SET SCHEMA s;`);
  assert.deepEqual((renamed.triggers![0]!.definition as { constraint: unknown }).constraint, {
    from: { name: "v", schema: "s" },
  });
  const view = convert(`${base} CREATE VIEW vw AS SELECT 1 AS a; ${constraint("FROM vw")}
    ALTER VIEW vw RENAME TO vw2;`);
  assert.deepEqual((view.triggers![0]!.definition as { constraint: unknown }).constraint, {
    from: { name: "vw2", schema: "public" },
  });
});

test("whole-row OLD and NEW in WHEN", () => {
  const when = (timing: string, event: string, condition: string, level = "FOR EACH ROW") =>
    `${base} CREATE TRIGGER x ${timing} ${event} ON t ${level} WHEN (${condition}) EXECUTE FUNCTION f();`;
  const model = convert(when("BEFORE", "UPDATE", "NEW.* IS DISTINCT FROM OLD.*"));
  roundTrip(model);
  roundTrip(convert(when("AFTER", "UPDATE", "OLD IS NOT NULL AND (NEW).a = 1")));
  const refused = (sql: string) => failures(sql).map(([code, message]) => `${code}: ${message}`);
  assert.deepEqual(refused(when("BEFORE", "INSERT", "OLD IS NULL")), [
    "InvalidTrigger: Trigger x on public.t: the WHEN condition of an INSERT trigger cannot reference OLD values",
  ]);
  assert.deepEqual(refused(when("AFTER", "DELETE", "NEW.* IS NULL")), [
    "InvalidTrigger: Trigger x on public.t: the WHEN condition of a DELETE trigger cannot reference NEW values",
  ]);
  assert.deepEqual(refused(when("AFTER", "UPDATE", "OLD IS NULL", "FOR EACH STATEMENT")), [
    "InvalidTrigger: Trigger x on public.t: the WHEN condition of a statement trigger cannot reference column values",
  ]);
  assert.deepEqual(
    refused(
      `${base} CREATE TABLE g (a integer, b integer GENERATED ALWAYS AS (a + 1) STORED);
       CREATE TRIGGER x BEFORE UPDATE ON g FOR EACH ROW WHEN (NEW IS NOT NULL) EXECUTE FUNCTION f();`,
    ),
    [
      "InvalidTrigger: Trigger x on public.g: the WHEN condition of a BEFORE trigger cannot reference NEW generated columns",
    ],
  );
  // AFTER sees the stored value: allowed.
  convert(
    `${base} CREATE TABLE g (a integer, b integer GENERATED ALWAYS AS (a + 1) STORED);
     CREATE TRIGGER x AFTER UPDATE ON g FOR EACH ROW WHEN (NEW.* IS DISTINCT FROM OLD.*) EXECUTE FUNCTION f();`,
  );
});

test("ALTER TRIGGER … RENAME TO re-keys the trigger and its comment", () => {
  const model = convert(`${base}
    CREATE TRIGGER a AFTER INSERT ON t EXECUTE FUNCTION f();
    CREATE TRIGGER b AFTER INSERT ON t EXECUTE FUNCTION f();
    COMMENT ON TRIGGER a ON t IS 'hello';
    ALTER TRIGGER a ON t RENAME TO c;`);
  assert.deepEqual(
    model.triggers!.map((item) => [item.name, item.identity.name, item.comment]),
    [
      ["b", "b", undefined],
      ["c", "c", "hello"],
    ],
  );
  roundTrip(model);
  const errors = (alter: string) =>
    failures(`${base} CREATE TRIGGER a AFTER INSERT ON t EXECUTE FUNCTION f();
    CREATE TRIGGER b AFTER INSERT ON t EXECUTE FUNCTION f(); ${alter}`);
  assert.deepEqual(errors("ALTER TRIGGER a ON t RENAME TO b"), [
    [
      "DuplicateTrigger",
      'ALTER TRIGGER a ON public.t RENAME TO b: trigger "b" for relation "t" already exists',
    ],
  ]);
  // PostgreSQL 18.7: a rename to its own name changes nothing.
  convert(
    `${base} CREATE TRIGGER a AFTER INSERT ON t EXECUTE FUNCTION f(); ALTER TRIGGER a ON t RENAME TO a;`,
  );
  assert.deepEqual(errors("ALTER TRIGGER z ON t RENAME TO y"), [
    [
      "UndeclaredTrigger",
      'ALTER TRIGGER z ON public.t RENAME TO y: trigger "z" for table "t" does not exist',
    ],
  ]);
  assert.deepEqual(
    errors("ALTER TRIGGER a ON nope RENAME TO y").map(([code]) => code),
    ["UndeclaredTable"],
  );
});

test("a partitioned parent renames its clones, and a clone is not renamed alone", () => {
  const partitioned = `${base} CREATE TABLE p (a integer) PARTITION BY RANGE (a);
    CREATE TABLE p1 PARTITION OF p FOR VALUES FROM (0) TO (10);
    CREATE TRIGGER x AFTER INSERT ON p FOR EACH ROW EXECUTE FUNCTION f();`;
  const model = convert(`${partitioned} ALTER TRIGGER x ON p RENAME TO y;`);
  assert.deepEqual(
    model.triggers!.map((item) => [item.target.name, item.name]),
    [
      ["p", "y"],
      ["p1", "y"],
    ],
  );
  assert.deepEqual(failures(`${partitioned} ALTER TRIGGER x ON p1 RENAME TO y;`), [
    [
      "IncompatibleChange",
      'ALTER TRIGGER x ON public.p1 RENAME TO y: cannot rename trigger "x" on table "p1"',
    ],
  ]);
});

test("ALTER TRIGGER … [NO] DEPENDS ON EXTENSION keeps sorted extension names", () => {
  const model = convert(`${base} CREATE EXTENSION citext;
    CREATE TRIGGER a AFTER INSERT ON t EXECUTE FUNCTION f();
    ALTER TRIGGER a ON t DEPENDS ON EXTENSION plpgsql;
    ALTER TRIGGER a ON t DEPENDS ON EXTENSION citext;
    ALTER TRIGGER a ON t DEPENDS ON EXTENSION citext;`);
  const depends = (item: DatabaseSchema) =>
    (item.triggers![0]!.definition as Record<string, unknown>)["postgresql:dependsOn"];
  assert.deepEqual(depends(model), ["citext", "plpgsql"]);
  assert.match(roundTrip(model), /ALTER TRIGGER a ON public\.t DEPENDS ON EXTENSION citext;/);
  const removed = convert(`${base} CREATE EXTENSION citext;
    CREATE TRIGGER a AFTER INSERT ON t EXECUTE FUNCTION f();
    ALTER TRIGGER a ON t DEPENDS ON EXTENSION citext;
    ALTER TRIGGER a ON t NO DEPENDS ON EXTENSION citext;
    ALTER TRIGGER a ON t NO DEPENDS ON EXTENSION citext;`);
  assert.equal(depends(removed), undefined);
  assert.deepEqual(
    failures(`${base} CREATE TRIGGER a AFTER INSERT ON t EXECUTE FUNCTION f();
      ALTER TRIGGER a ON t DEPENDS ON EXTENSION nope;`).map(([code]) => code),
    ["UndeclaredExtension"],
  );
  // OR REPLACE drops the dependency, and DROP EXTENSION drops the trigger (checked natively).
  const replaced = convert(`${base} CREATE TRIGGER a AFTER INSERT ON t EXECUTE FUNCTION f();
    ALTER TRIGGER a ON t DEPENDS ON EXTENSION plpgsql;
    CREATE OR REPLACE TRIGGER a AFTER INSERT ON t EXECUTE FUNCTION f();`);
  assert.equal(depends(replaced), undefined);
  const dropped = convert(`${base} CREATE EXTENSION citext;
    CREATE TRIGGER a AFTER INSERT ON t EXECUTE FUNCTION f();
    ALTER TRIGGER a ON t DEPENDS ON EXTENSION citext; DROP EXTENSION citext;`);
  assert.equal(dropped.triggers, undefined);
});

test("DROP TRIGGER takes IF EXISTS, CASCADE and RESTRICT", () => {
  const trigger = "CREATE TRIGGER a AFTER INSERT ON t EXECUTE FUNCTION f();";
  for (const drop of [
    "DROP TRIGGER a ON t",
    "DROP TRIGGER IF EXISTS a ON t",
    "DROP TRIGGER a ON t CASCADE",
    "DROP TRIGGER a ON t RESTRICT",
  ]) {
    assert.equal(convert(`${base} ${trigger} ${drop};`).triggers, undefined, drop);
  }
  // A missing trigger or relation is skipped with IF EXISTS, and refused without it.
  for (const skipped of [
    "DROP TRIGGER IF EXISTS z ON t",
    "DROP TRIGGER IF EXISTS a ON nope",
    "DROP TRIGGER IF EXISTS a ON nope.t",
  ]) {
    assert.equal(convert(`${base} ${trigger} ${skipped};`).triggers!.length, 1, skipped);
  }
  assert.deepEqual(
    failures(`${base} DROP TRIGGER z ON t;`).map(([code]) => code),
    ["UndeclaredTrigger"],
  );
  assert.deepEqual(
    failures(`${base} DROP TRIGGER z ON nope;`).map(([code]) => code),
    ["UndeclaredTable"],
  );
});
