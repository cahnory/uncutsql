// ADR 0061 Decisions 10.3 and 10.4: CREATE, ALTER and DROP EVENT TRIGGER in the codec, replay and
// write-back. PostgreSQL's side is in native/event-triggers.ts.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema, schema, toDatabaseSchema } from "../src/index.ts";
import type { Statement } from "../src/index.ts";
import { commandTag } from "../src/model/command-tags.ts";
import { eventTriggerTags, unsupportedEventTriggerTags } from "../src/model/event-trigger-tags.ts";
import { trivia } from "../src/tokens.ts";
import { withRoles } from "./declared-roles.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const documents = document(schema, trivia);
const parse = (sql: string) => run(documents.decode(sql));
const convert = (sql: string): DatabaseSchema => run(toDatabaseSchema(parse(withRoles(sql))));
const failures = (sql: string) => {
  const result = run(Effect.result(toDatabaseSchema(parse(withRoles(sql)))));
  assert.ok(Result.isFailure(result), sql);
  return result.failure.diagnostics.map((item) => [item.code, item.message]);
};
const codes = (sql: string) => failures(sql).map(([code]) => code);
/** The model written as SQL and read again, which must be the same model. */
const roundTrip = (model: DatabaseSchema): string => {
  const statements: readonly Statement[] = run(
    fromDatabaseSchema(JSON.parse(JSON.stringify(model))),
  );
  const text = run(documents.encode(statements));
  assert.deepEqual(convert(text), model, text);
  return text;
};

const base = `CREATE FUNCTION f() RETURNS event_trigger LANGUAGE plpgsql AS 'BEGIN END';
  CREATE FUNCTION g() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';`;
const create = (name: string, rest = "ddl_command_end") =>
  `CREATE EVENT TRIGGER ${name} ON ${rest} EXECUTE FUNCTION f();`;
const definitionOf = (model: DatabaseSchema, name: string) =>
  model.eventTriggers!.find((item) => item.name === name)!.definition as Record<string, unknown>;

test("every form parses and is written back canonically", () => {
  for (const sql of [
    "CREATE EVENT TRIGGER a ON ddl_command_start EXECUTE FUNCTION f()",
    "CREATE EVENT TRIGGER a ON login EXECUTE PROCEDURE s.f()",
    "CREATE EVENT TRIGGER a ON sql_drop WHEN tag IN ('DROP TABLE', 'DROP VIEW') EXECUTE FUNCTION f()",
    "CREATE EVENT TRIGGER a ON ddl_command_end WHEN tag IN ('X') EXECUTE FUNCTION f()",
    "ALTER EVENT TRIGGER a DISABLE",
    "ALTER EVENT TRIGGER a ENABLE",
    "ALTER EVENT TRIGGER a ENABLE REPLICA",
    "ALTER EVENT TRIGGER a ENABLE ALWAYS",
    "ALTER EVENT TRIGGER a OWNER TO CURRENT_USER",
    "ALTER EVENT TRIGGER a OWNER TO r",
    "ALTER EVENT TRIGGER a RENAME TO b",
    "DROP EVENT TRIGGER a",
    "DROP EVENT TRIGGER IF EXISTS a CASCADE",
  ]) {
    const [statement] = parse(sql);
    assert.equal(run(documents.encode([statement!])), `${sql};`, sql);
  }
  // RESTRICT is the default, read and not kept.
  assert.equal(
    run(documents.encode(parse("DROP EVENT TRIGGER a RESTRICT"))),
    "DROP EVENT TRIGGER a;",
  );
});

test("an event trigger is a model entry with its event, tags and function", () => {
  const model = convert(`${base}
    ${create("plain")}
    CREATE EVENT TRIGGER tagged ON ddl_command_end WHEN TAG IN ('drop table', 'CREATE TABLE', 'CREATE TABLE') EXECUTE PROCEDURE f();
    ${create("off")} ALTER EVENT TRIGGER off DISABLE;
    ${create("rep")} ALTER EVENT TRIGGER rep ENABLE REPLICA;
    ${create("alw")} ALTER EVENT TRIGGER alw ENABLE ALWAYS;
    ${create("back")} ALTER EVENT TRIGGER back DISABLE; ALTER EVENT TRIGGER back ENABLE;
    ${create("owned")} ALTER EVENT TRIGGER owned OWNER TO admin;
    ${create("self")} ALTER EVENT TRIGGER self OWNER TO CURRENT_USER;`);
  assert.deepEqual(definitionOf(model, "plain"), {
    event: "ddl_command_end",
    function: { name: "f", schema: "public" },
  });
  // As `evttags` stores them: upper-cased, in written order, repeats kept.
  assert.deepEqual(definitionOf(model, "tagged")["tags"], [
    "DROP TABLE",
    "CREATE TABLE",
    "CREATE TABLE",
  ]);
  assert.equal(definitionOf(model, "off")["enabled"], "disabled");
  assert.equal(definitionOf(model, "rep")["enabled"], "replica");
  assert.equal(definitionOf(model, "alw")["enabled"], "always");
  assert.equal(definitionOf(model, "back")["enabled"], undefined);
  assert.equal(definitionOf(model, "owned")["postgresql:owner"], "admin");
  assert.equal(definitionOf(model, "self")["postgresql:owner"], undefined);
  const text = roundTrip(model);
  assert.match(text, /CREATE EVENT TRIGGER tagged ON ddl_command_end WHEN tag IN \('DROP TABLE'/);
  assert.match(text, /ALTER EVENT TRIGGER off DISABLE;/);
  assert.match(text, /ALTER EVENT TRIGGER alw ENABLE ALWAYS;/);
  assert.match(text, /ALTER EVENT TRIGGER owned OWNER TO admin;/);
});

test("the events and the tag filters are checked as PostgreSQL checks them", () => {
  const refused = (clause: string) =>
    failures(`${base} CREATE EVENT TRIGGER a ON ${clause} EXECUTE FUNCTION f();`);
  // The event and the filter variables are parse errors, as `CreateEventTrigger` refuses them.
  for (const [clause, message] of [
    ["nope", 'unrecognized event name "nope"'],
    ["ddl_command_start1", 'unrecognized event name "ddl_command_start1"'],
    ["ddl_command_end WHEN foo IN ('x')", 'unrecognized filter variable "foo"'],
    [
      "ddl_command_end WHEN tag IN ('CREATE TABLE') AND tag IN ('DROP TABLE')",
      'filter variable "tag" specified more than once',
    ],
    [
      "ddl_command_end WHEN tag IN ('CREATE TABLE') AND foo IN ('x')",
      'unrecognized filter variable "foo"',
    ],
  ] as const) {
    assert.throws(
      () => parse(`${base} CREATE EVENT TRIGGER a ON ${clause} EXECUTE FUNCTION f();`),
      (error: unknown) => (error as { message?: string }).message?.includes(message) === true,
      clause,
    );
  }
  assert.match(
    refused("ddl_command_end WHEN tag IN ('bogus')")[0]![1]!,
    /filter value "bogus" not recognized for filter variable "tag"/,
  );
  assert.match(
    refused("ddl_command_end WHEN tag IN ('select')")[0]![1]!,
    /event triggers are not supported for select/,
  );
  assert.match(
    refused("login WHEN tag IN ('CREATE TABLE')")[0]![1]!,
    /tag filtering is not supported for login event triggers/,
  );
  // table_rewrite takes ALTER MATERIALIZED VIEW, ALTER TABLE and ALTER TYPE only.
  assert.match(
    refused("table_rewrite WHEN tag IN ('CREATE TABLE')")[0]![1]!,
    /event triggers are not supported for CREATE TABLE/,
  );
  assert.equal(
    convert(
      `${base} CREATE EVENT TRIGGER a ON table_rewrite WHEN tag IN ('ALTER TYPE', 'alter table') EXECUTE FUNCTION f();`,
    ).eventTriggers!.length,
    1,
  );
  // The lists agree with each other: no tag is both.
  for (const tag of unsupportedEventTriggerTags) {
    assert.equal(eventTriggerTags.has(tag), false, tag);
  }
});

test("the function takes no argument and returns event_trigger", () => {
  assert.deepEqual(codes(`${base} CREATE EVENT TRIGGER a ON login EXECUTE FUNCTION g();`), [
    "IncompatibleChange",
  ]);
  assert.match(
    failures(`${base} CREATE EVENT TRIGGER a ON login EXECUTE FUNCTION g();`)[0]![1]!,
    /function g must return type event_trigger/,
  );
  assert.deepEqual(codes(`${base} CREATE EVENT TRIGGER a ON login EXECUTE FUNCTION nope();`), [
    "UndeclaredFunction",
  ]);
  assert.deepEqual(codes(`CREATE EVENT TRIGGER a ON login EXECUTE FUNCTION f();`), [
    "UndeclaredFunction",
  ]);
});

test("statements on event triggers refuse as PostgreSQL does", () => {
  assert.deepEqual(codes(`${base} ${create("a")} ${create("a")}`), ["DuplicateEventTrigger"]);
  // A duplicate comes before a bad function, as in PostgreSQL.
  assert.deepEqual(
    codes(`${base} ${create("a")} CREATE EVENT TRIGGER a ON login EXECUTE FUNCTION g();`),
    ["DuplicateEventTrigger"],
  );
  assert.deepEqual(codes("ALTER EVENT TRIGGER a DISABLE;"), ["UndeclaredEventTrigger"]);
  assert.deepEqual(codes("ALTER EVENT TRIGGER a OWNER TO r;"), ["UndeclaredEventTrigger"]);
  assert.deepEqual(codes("ALTER EVENT TRIGGER a RENAME TO b;"), ["UndeclaredEventTrigger"]);
  assert.deepEqual(codes("DROP EVENT TRIGGER a;"), ["UndeclaredEventTrigger"]);
  assert.deepEqual(
    codes(`${base} ${create("a")} ${create("b")} ALTER EVENT TRIGGER a RENAME TO b;`),
    ["DuplicateEventTrigger"],
  );
  // A rename to its own name collides too (PostgreSQL 18.7, checked natively).
  assert.deepEqual(codes(`${base} ${create("a")} ALTER EVENT TRIGGER a RENAME TO a;`), [
    "DuplicateEventTrigger",
  ]);
  // IF EXISTS on a missing event trigger has no effect.
  assert.equal(convert("DROP EVENT TRIGGER IF EXISTS a;").eventTriggers, undefined);
});

test("rename and drop", () => {
  const model = convert(`${base} ${create("a")} ${create("b")} ALTER EVENT TRIGGER a DISABLE;
    ALTER EVENT TRIGGER a RENAME TO c; DROP EVENT TRIGGER b;`);
  assert.deepEqual(
    model.eventTriggers!.map((item) => item.name),
    ["c"],
  );
  assert.equal(definitionOf(model, "c")["enabled"], "disabled");
  assert.equal(
    convert(`${base} ${create("a")} DROP EVENT TRIGGER a CASCADE;`).eventTriggers,
    undefined,
  );
});

test("the function is a dependency", () => {
  const withTrigger = `${base} ${create("a")}`;
  assert.deepEqual(codes(`${withTrigger} DROP FUNCTION f();`), ["DependentObject"]);
  assert.match(
    failures(`${withTrigger} DROP FUNCTION f();`)[0]![1]!,
    /event trigger a depends on function/,
  );
  // CASCADE drops the event trigger.
  const cascaded = convert(`${withTrigger} DROP FUNCTION f() CASCADE;`);
  assert.equal(cascaded.eventTriggers, undefined);
  // Dropping the schema of the function with CASCADE drops it too.
  const inSchema = convert(`CREATE SCHEMA s;
    CREATE FUNCTION s.f() RETURNS event_trigger LANGUAGE plpgsql AS 'BEGIN END';
    CREATE EVENT TRIGGER a ON login EXECUTE FUNCTION s.f(); DROP SCHEMA s CASCADE;`);
  assert.equal(inSchema.eventTriggers, undefined);
  // A rename or a move of the function follows.
  const moved = convert(`${withTrigger} CREATE SCHEMA s;
    ALTER FUNCTION f() RENAME TO f2; ALTER FUNCTION f2() SET SCHEMA s;`);
  assert.deepEqual(definitionOf(moved, "a")["function"], { name: "f2", schema: "s" });
  // Only the overload without parameters is run.
  const overload =
    convert(`${withTrigger} CREATE FUNCTION f(integer) RETURNS integer LANGUAGE sql AS 'SELECT 1';
    DROP FUNCTION f(integer);`);
  assert.equal(overload.eventTriggers!.length, 1);
});

test("ALTER SCHEMA RENAME is followed by the function of an event trigger", () => {
  const model = convert(`CREATE SCHEMA s;
    CREATE FUNCTION s.f() RETURNS event_trigger LANGUAGE plpgsql AS 'BEGIN END';
    CREATE EVENT TRIGGER e ON ddl_command_start EXECUTE FUNCTION s.f(); ALTER SCHEMA s RENAME TO t;`);
  assert.deepEqual(definitionOf(model, "e")["function"], { name: "f", schema: "t" });
  const text = roundTrip(model);
  assert.match(text, /EXECUTE FUNCTION t\.f\(\)/);
  assert.deepEqual(
    codes(`CREATE SCHEMA s;
    CREATE FUNCTION s.f() RETURNS event_trigger LANGUAGE plpgsql AS 'BEGIN END';
    CREATE EVENT TRIGGER e ON ddl_command_start EXECUTE FUNCTION s.f(); ALTER SCHEMA s RENAME TO t;
    DROP FUNCTION t.f();`),
    ["DependentObject"],
  );
});

test("a later document finds an event trigger of an earlier one", () => {
  const model = convert(`${base} ${create("a")}; ${create("b", "login")} DROP EVENT TRIGGER a;`);
  assert.deepEqual(
    model.eventTriggers!.map((item) => item.name),
    ["b"],
  );
});

test("a statement in BEGIN ATOMIC is refused as the utility command it is", () => {
  const tag = (sql: string) => commandTag(parse(sql)[0]!);
  assert.equal(tag("CREATE EVENT TRIGGER a ON login EXECUTE FUNCTION f()"), "CREATE EVENT TRIGGER");
  assert.equal(tag("ALTER EVENT TRIGGER a DISABLE"), "ALTER EVENT TRIGGER");
  assert.equal(tag("ALTER EVENT TRIGGER a RENAME TO b"), "ALTER EVENT TRIGGER");
  assert.equal(tag("DROP EVENT TRIGGER a"), "DROP EVENT TRIGGER");
  for (const sql of [
    "CREATE EVENT TRIGGER a ON login EXECUTE FUNCTION f()",
    "DROP EVENT TRIGGER a",
  ]) {
    assert.match(
      failures(
        `${base} CREATE FUNCTION w() RETURNS void LANGUAGE sql BEGIN ATOMIC ${sql}; END;`,
      )[0]![1]!,
      /(CREATE|DROP) EVENT TRIGGER is not yet supported in unquoted SQL function body/,
      sql,
    );
  }
});

test("a model written back keeps event triggers after the functions", () => {
  const model = convert(`${base} CREATE TABLE t (a integer);
    ${create("a")} ALTER EVENT TRIGGER a DISABLE;`);
  const text = roundTrip(model);
  assert.ok(text.indexOf("CREATE FUNCTION") < text.indexOf("CREATE EVENT TRIGGER"), text);
  assert.ok(text.indexOf("CREATE EVENT TRIGGER") < text.indexOf("ALTER EVENT TRIGGER"), text);
});

test("write-back refuses a definition that PostgreSQL does not represent", () => {
  const model = convert(`${base} ${create("a")}`);
  const bad = { ...model, eventTriggers: [{ definition: { event: 1 }, name: "a" }] };
  const result = run(Effect.result(fromDatabaseSchema(bad as unknown as DatabaseSchema)));
  assert.ok(Result.isFailure(result));
});
