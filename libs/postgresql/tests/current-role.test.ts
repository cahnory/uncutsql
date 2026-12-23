// ADR 0074 Decision 3.2 and planner decisions H1 to H4 and H6 (PGP-07-3): the current role of a
// document and the owner of what it creates.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { privilegesKey } from "@uncutsql/core";
import type { DatabaseSchema } from "@uncutsql/core";

import { replayAfter } from "../src/database.ts";
import { dialect } from "../src/index.ts";
import { commandTag } from "../src/model/command-tags.ts";
import { schemaDependencies } from "../src/schema-dependencies.ts";

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));

const run = (...documents: readonly string[]) =>
  Effect.runSync(
    Effect.result(dialect.toDatabaseSchema(dialect.combineSchemas!(documents.map(parse)), "after")),
  );

const model = (...documents: readonly string[]): DatabaseSchema => {
  const result = run(...documents);
  if (Result.isFailure(result)) {
    assert.fail(JSON.stringify(result.failure, null, 2));
  }
  return result.success;
};

const refused = (...documents: readonly string[]) => {
  const result = run(...documents);
  assert.ok(Result.isFailure(result));
  return (
    result.failure as unknown as { diagnostics: { code: string; message: string }[] }
  ).diagnostics.map(({ code, message }) => [code, message]);
};

const ownerKey = "postgresql:owner";

/** The recorded owner of every object, by name. */
const owners = (database: DatabaseSchema) => {
  const found: Record<string, unknown> = {};
  for (const value of Object.values(database)) {
    for (const item of Array.isArray(value) ? value : []) {
      const { definition, name, options } = item as {
        readonly definition?: Record<string, unknown>;
        readonly name?: string;
        readonly options?: Record<string, unknown>;
      };
      const owner = options?.[ownerKey] ?? definition?.[ownerKey] ?? definition?.["owner"];
      if (name !== undefined && owner !== undefined) {
        found[name] = owner;
      }
    }
  }
  for (const list of [database.environment?.databases, database.environment?.tablespaces]) {
    for (const { definition, name } of list ?? []) {
      const owner = (definition as Record<string, unknown>)[ownerKey];
      if (owner !== undefined) {
        found[name] = owner;
      }
    }
  }
  return found;
};

const roles = "DECLARE EXTERNAL ROLE r; DECLARE EXTERNAL ROLE q; DECLARE EXTERNAL ROLE s";

/** The grantee of the grant each probe makes to a role word, by table. */
const granted = (database: DatabaseSchema) =>
  (database.privileges ?? []).flatMap(({ items, target }) =>
    items
      .filter((item) => item.privilege === "SELECT" && item.grantee !== item.grantor)
      .map((item) => `${privilegesKey(target)}:${item.grantee}`),
  );

const probe = (name: string) =>
  [`CREATE TABLE ${name} (a int)`, `GRANT SELECT ON ${name} TO CURRENT_USER, SESSION_USER`].join(
    ";\n",
  );

test("each word denotes the role or the session user after each switch", () => {
  const database = model(
    [
      roles,
      "SET SESSION AUTHORIZATION s",
      probe("a"),
      "SET ROLE r",
      probe("b"),
      "RESET ROLE",
      probe("c"),
      "SET ROLE r",
      "SET ROLE NONE",
      probe("d"),
      "SET ROLE r",
      // Setting the session user clears the role.
      "SET SESSION AUTHORIZATION q",
      probe("e"),
      "SET SESSION AUTHORIZATION DEFAULT",
      "SET ROLE r",
      probe("f"),
      "RESET SESSION AUTHORIZATION",
      probe("g"),
    ].join(";\n"),
  );
  assert.deepEqual(owners(database), { a: "s", b: "r", c: "s", d: "s", e: "q", f: "r" });
  // The owner holds its default list: only another role's grant is an item of its own.
  assert.deepEqual(granted(database).toSorted(), [
    "table public.b:s",
    "table public.f:CURRENT_USER",
  ]);
});

test("the words are named at the positions that name a role", () => {
  const database = model(
    [
      roles,
      "CREATE TABLE t (a int)",
      "CREATE SCHEMA app",
      "SET ROLE r",
      "ALTER TABLE t OWNER TO CURRENT_ROLE",
      "ALTER SCHEMA app OWNER TO SESSION_USER",
      "CREATE POLICY p ON t TO CURRENT_USER",
      "ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO q",
    ].join(";\n"),
  );
  assert.deepEqual(owners(database), { t: "r" });
  assert.deepEqual(database.policies![0]!.definition["roles"], ["r"]);
  assert.deepEqual(
    database.defaultPrivileges!.map(({ role }) => role),
    ["r"],
  );
});

test("each document starts as the migration role", () => {
  assert.deepEqual(
    owners(model(`${roles}; SET ROLE r; CREATE TABLE a (x int)`, "CREATE TABLE b (x int)")),
    { a: "r" },
  );
});

test("LOCAL lasts until COMMIT and has no effect outside a transaction", () => {
  assert.deepEqual(
    owners(
      model(
        [
          roles,
          "SET LOCAL ROLE r",
          "CREATE TABLE a (x int)",
          "BEGIN",
          "SET LOCAL ROLE r",
          "CREATE TABLE b (x int)",
          "COMMIT",
          "CREATE TABLE c (x int)",
          "BEGIN",
          "SET ROLE q",
          "SET LOCAL ROLE r",
          "CREATE TABLE d (x int)",
          "COMMIT",
          "CREATE TABLE e (x int)",
        ].join(";\n"),
      ),
    ),
    { b: "r", d: "r", e: "q" },
  );
});

test("a role a switch names must exist", () => {
  assert.deepEqual(refused("SET ROLE nobody"), [
    ["UndeclaredRole", 'SET ROLE: role "nobody" does not exist'],
  ]);
  assert.deepEqual(refused("SET SESSION AUTHORIZATION public"), [
    ["UndeclaredRole", 'SET SESSION AUTHORIZATION: role "public" does not exist'],
  ]);
});

test("objects of every kind a statement creates get the current role", () => {
  const database = model(
    [
      "CREATE ROLE r SUPERUSER",
      "SET ROLE r",
      "CREATE SCHEMA app",
      "CREATE TABLE app.t (id serial, i int GENERATED ALWAYS AS IDENTITY)",
      "CREATE VIEW app.v AS SELECT 1 AS a",
      "CREATE SEQUENCE app.s",
      "CREATE TYPE app.e AS ENUM ('a')",
      "CREATE DOMAIN app.d AS int",
      "CREATE FUNCTION app.f() RETURNS int LANGUAGE sql AS 'select 1'",
      'CREATE COLLATION app.c FROM "C"',
      "CREATE PUBLICATION pub",
      "CREATE DATABASE db",
      "CREATE TABLESPACE ts LOCATION '/x'",
      "CREATE EXTENSION hstore SCHEMA app",
    ].join(";\n"),
  );
  assert.deepEqual(
    owners(database),
    Object.fromEntries(
      ["app", "t", "v", "s", "e", "d", "f", "c", "pub", "db", "ts"].map((name) => [name, "r"]),
    ),
  );
  assert.equal(database.sequences!.length, 2);
});

test("an explicit owner is kept, also one that denotes the migration role", () => {
  assert.deepEqual(
    owners(
      model(
        [
          roles,
          "SET ROLE r",
          "CREATE SCHEMA a AUTHORIZATION SESSION_USER",
          "CREATE SCHEMA b AUTHORIZATION q",
          "CREATE TABLESPACE ts OWNER SESSION_USER LOCATION '/x'",
          "CREATE DATABASE db OWNER q",
        ].join(";\n"),
      ),
    ),
    { b: "q", db: "q" },
  );
});

test("CREATE IF NOT EXISTS and OR REPLACE by the owner keep it", () => {
  const statements = [
    "CREATE SCHEMA IF NOT EXISTS app",
    "CREATE TABLE IF NOT EXISTS app.t (a int)",
    "CREATE SEQUENCE IF NOT EXISTS app.s",
    'CREATE COLLATION IF NOT EXISTS app.c FROM "C"',
  ];
  const replaced = [
    "CREATE OR REPLACE VIEW app.v AS SELECT 1 AS a",
    "CREATE OR REPLACE FUNCTION app.f() RETURNS int LANGUAGE sql AS 'select 1'",
  ];
  const database = model(
    [roles, "SET ROLE r", ...statements, ...replaced, ...statements, ...replaced].join(";\n"),
  );
  assert.deepEqual(owners(database), { app: "r", c: "r", f: "r", s: "r", t: "r", v: "r" });
});

test("elements under AUTHORIZATION run as its role, with its default privileges", () => {
  const database = model(
    [
      roles,
      "ALTER DEFAULT PRIVILEGES FOR ROLE r GRANT SELECT ON TABLES TO q",
      "CREATE SCHEMA app AUTHORIZATION r CREATE TABLE t (a int) CREATE VIEW v AS SELECT 1 AS a GRANT INSERT ON t TO CURRENT_USER, SESSION_USER",
    ].join(";\n"),
  );
  assert.deepEqual(owners(database), { app: "r", t: "r", v: "r" });
  const table = database.privileges!.find((list) => privilegesKey(list.target) === "table app.t")!;
  assert.ok(table.items.some((item) => item.grantee === "q" && item.privilege === "SELECT"));
  assert.ok(
    table.items.some((item) => item.grantee === "CURRENT_USER" && item.privilege === "INSERT"),
  );
});

test("an unnamed CREATE SCHEMA AUTHORIZATION takes the name of a switched role only", () => {
  const unnamed = "CREATE SCHEMA AUTHORIZATION CURRENT_USER";
  assert.equal(refused(unnamed)[0]![0], "OpaqueStatement");
  assert.equal(
    refused(`${roles}; SET ROLE r; CREATE SCHEMA AUTHORIZATION SESSION_USER`)[0]![0],
    "OpaqueStatement",
  );
  const switched = `${roles}; SET ROLE r; ${unnamed}`;
  assert.deepEqual(owners(model(switched)), { r: "r" });
  const { declares } = schemaDependencies(parse(switched));
  assert.ok(declares.some((item) => item.kind === "schema" && item.key === "r"));
});

test("the current role and the session user are neither dropped nor renamed", () => {
  const setup = "CREATE ROLE a; CREATE ROLE b";
  const cases: readonly (readonly [string, string])[] = [
    ["SET ROLE a; DROP ROLE a", "current user cannot be dropped"],
    ["SET SESSION AUTHORIZATION a; DROP ROLE a", "current user cannot be dropped"],
    ["SET SESSION AUTHORIZATION a; SET ROLE b; DROP ROLE a", "session user cannot be dropped"],
    ["SET ROLE a; ALTER ROLE a RENAME TO c", "current user cannot be renamed"],
    ["SET SESSION AUTHORIZATION a; ALTER ROLE a RENAME TO c", "session user cannot be renamed"],
  ];
  for (const [sql, message] of cases) {
    const [first] = refused(`${setup}; ${sql}`);
    assert.equal(first![0], "IncompatibleChange", sql);
    assert.ok(first![1]!.endsWith(`: ${message}`), `${sql}: ${first![1]}`);
  }
  model(`${setup}; SET ROLE a; DROP ROLE b`);
});

test("an extension's owner blocks DROP ROLE until the extension goes", () => {
  const setup = "CREATE ROLE a; SET ROLE a; CREATE EXTENSION hstore; RESET ROLE";
  assert.match(refused(`${setup}; DROP ROLE a`)[0]![1]!, /owner of extension hstore/);
  assert.match(
    refused(`${setup}; ALTER ROLE a RENAME TO b; DROP ROLE b`)[0]![1]!,
    /owner of extension hstore/,
  );
  model(`${setup}; DROP EXTENSION hstore; DROP ROLE a`);
});

test("the switches have command tags and no diagnostic of their own", () => {
  assert.deepEqual(parse("RESET ROLE; SET ROLE NONE").map(commandTag), ["RESET", "SET"]);
  model("RESET ROLE; RESET SESSION AUTHORIZATION; SET ROLE NONE");
});

test("replayAfter is the combined replay across role switches", () => {
  const setup = `${roles}; SET ROLE r; CREATE SCHEMA app`;
  const probes = [
    "CREATE TABLE app.t (a int)",
    "SET ROLE q; CREATE SCHEMA AUTHORIZATION CURRENT_USER CREATE TABLE u (a int)",
    "DROP ROLE r",
  ];
  const after = replayAfter(parse(setup));
  for (const sql of probes) {
    const statements = dialect.combineSchemas!([parse(setup), parse(sql)]);
    assert.deepStrictEqual(
      Effect.runSync(Effect.result(after(parse(sql)))),
      Effect.runSync(
        Effect.result(
          Effect.andThen(
            dialect.toDatabaseSchema(statements, "after", { onDataStatement: () => {} }),
            dialect.toDataFlow!(statements),
          ),
        ),
      ),
      sql,
    );
  }
});
