// ADR 0074 Decision 7.3 and planner decisions H7 and H9 (PGP-07-5): REASSIGN OWNED over the model
// and the cluster state.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { privilegesKey } from "@uncutsql/core";
import type { DatabaseSchema } from "@uncutsql/core";

import { dialect } from "../src/index.ts";
import { modelOf, script, upMigration } from "./workflow.ts";

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));

const run = (statements: readonly string[]) =>
  Effect.runSync(Effect.result(dialect.toDatabaseSchema(parse(statements.join("; ")), "after")));

const model = (statements: readonly string[]): DatabaseSchema => {
  const result = run(statements);
  if (Result.isFailure(result)) {
    assert.fail(JSON.stringify(result.failure, null, 2));
  }
  return result.success;
};

const refused = (statements: readonly string[]) => {
  const result = run(statements);
  assert.ok(Result.isFailure(result));
  return (
    result.failure as unknown as { diagnostics: { code: string; message: string }[] }
  ).diagnostics.map(({ code, message }) => [code, message]);
};

const roles = ["DECLARE EXTERNAL ROLE r", "DECLARE EXTERNAL ROLE q", "DECLARE EXTERNAL ROLE s"];

const ownerKey = "postgresql:owner";

/** The recorded owner of every object, by name. */
const owners = (database: DatabaseSchema) => {
  const found: Record<string, unknown> = {};
  const lists = [
    ...Object.values(database),
    database.environment?.databases,
    database.environment?.tablespaces,
  ];
  for (const list of lists) {
    for (const item of Array.isArray(list) ? list : []) {
      const { definition, identity, name, options } = item as {
        readonly definition?: Record<string, unknown>;
        readonly identity?: { readonly name: string };
        readonly name?: string;
        readonly options?: Record<string, unknown>;
      };
      const owner = options?.[ownerKey] ?? definition?.[ownerKey] ?? definition?.["owner"];
      const known = name ?? identity?.name;
      if (known !== undefined && owner !== undefined) {
        found[known] = owner;
      }
    }
  }
  return found;
};

const lists = (database: DatabaseSchema) =>
  Object.fromEntries(
    (database.privileges ?? []).map(({ items, target }) => [
      privilegesKey(target),
      items
        .map(({ grantee, grantor, privilege }) => `${grantee}:${privilege}/${grantor}`)
        .toSorted(),
    ]),
  );

const created = [
  "CREATE SCHEMA app",
  "CREATE TABLE t (a serial, b int)",
  "CREATE VIEW v AS SELECT 1 AS a",
  "CREATE SEQUENCE os",
  "ALTER SEQUENCE os OWNED BY t.b",
  "CREATE TYPE e AS ENUM ('x')",
  "CREATE FUNCTION f() RETURNS int LANGUAGE sql AS 'select 1'",
  "CREATE PUBLICATION p FOR TABLE t",
];

const names = ["app", "t", "v", "e", "f", "p"];

const every = (role: string) => Object.fromEntries(names.map((name) => [name, role]));

test("the objects of the listed roles go to the new owner, and back to the migration role", () => {
  const given = [...roles, ...created, "REASSIGN OWNED BY CURRENT_USER TO r"];
  assert.deepEqual(owners(model(given)), every("r"));
  assert.deepEqual(
    owners(model([...given, "REASSIGN OWNED BY r, q TO CURRENT_USER"])),
    owners(model([...roles, ...created])),
  );
  // A list: what each role owns, and nothing of another one.
  const listed = model([
    ...roles,
    ...created,
    "ALTER TABLE t OWNER TO r",
    "ALTER VIEW v OWNER TO q",
    "ALTER TYPE e OWNER TO s",
    "REASSIGN OWNED BY r, q TO s",
  ]);
  assert.deepEqual(owners(listed), { e: "s", t: "s", v: "s" });
});

test("a word on either side is the switched role", () => {
  const database = model([
    ...roles,
    "CREATE TABLE mine (a int)",
    "SET ROLE r",
    "CREATE TABLE theirs (a int)",
    "REASSIGN OWNED BY CURRENT_USER TO q",
    "REASSIGN OWNED BY SESSION_USER TO CURRENT_USER",
  ]);
  assert.deepEqual(owners(database), { mine: "r", theirs: "q" });
});

test("lists follow the new owner; what only names the old one stays", () => {
  const database = model([
    ...roles,
    "CREATE TABLE t (a serial)",
    "CREATE TABLE other (a int)",
    "ALTER TABLE t OWNER TO r",
    "GRANT SELECT ON t TO s",
    "GRANT USAGE ON SEQUENCE t_a_seq TO s",
    "GRANT SELECT ON other TO r",
    "ALTER DEFAULT PRIVILEGES FOR ROLE r GRANT SELECT ON TABLES TO s",
    "REASSIGN OWNED BY r TO q",
  ]);
  const found = lists(database);
  for (const items of [found["table public.t"]!, found["sequence public.t_a_seq"]!]) {
    assert.ok(items.every((item) => item.endsWith("/q") && !item.startsWith("r:")));
  }
  assert.ok(found["table public.other"]!.some((item) => item.startsWith("r:SELECT/")));
  assert.equal(database.defaultPrivileges?.[0]?.role, "r");
});

test("the public schema without a recorded owner is pg_database_owner's", () => {
  assert.deepEqual(owners(model([...roles, "REASSIGN OWNED BY CURRENT_USER TO r"])), {});
  assert.deepEqual(
    owners(model([...roles, "ALTER SCHEMA public OWNER TO q", "REASSIGN OWNED BY q TO r"])),
    { public: "r" },
  );
});

test("created databases and tablespaces follow, with a change each", () => {
  const setup = [
    ...roles,
    "CREATE DATABASE db OWNER r",
    "CREATE DATABASE other OWNER q",
    "CREATE TABLESPACE ts OWNER r LOCATION '/t'",
    "GRANT CONNECT ON DATABASE db TO s",
  ];
  const database = model([...setup, "REASSIGN OWNED BY r TO q"]);
  assert.deepEqual(owners(database), { db: "q", other: "q", ts: "q" });
  assert.deepEqual(
    database.environment!.changes!.slice(model(setup).environment!.changes!.length),
    [
      { action: "alter", kind: "database", name: "db" },
      { action: "alter", kind: "tablespace", name: "ts" },
    ],
  );
  const definition = database.environment!.databases!.find(({ name }) => name === "db")!
    .definition as Record<string, unknown>;
  const items = definition["postgresql:privileges"] as readonly { grantor: string }[];
  assert.ok(items.every(({ grantor }) => grantor === "q"));
  // Nothing of a role that owns no cluster object, and none of a database replay did not create.
  assert.equal(
    model([...roles, "REASSIGN OWNED BY CURRENT_USER TO r"]).environment?.changes,
    undefined,
  );
});

test("the refusals are PostgreSQL's, in its order, and change nothing", () => {
  const setup = [...roles, "CREATE TABLE t (a int)", "ALTER TABLE t OWNER TO r"];
  const cases: readonly (readonly [string, string, string])[] = [
    ["REASSIGN OWNED BY r, nobody TO q", "UndeclaredRole", 'role "nobody" does not exist'],
    ["REASSIGN OWNED BY r TO nobody", "UndeclaredRole", 'role "nobody" does not exist'],
    ["REASSIGN OWNED BY PUBLIC TO q", "UndeclaredRole", 'role "public" does not exist'],
    ["REASSIGN OWNED BY r TO PUBLIC", "UndeclaredRole", 'role "public" does not exist'],
    ["REASSIGN OWNED BY pg_monitor TO nobody", "UndeclaredRole", 'role "nobody" does not exist'],
    [
      "REASSIGN OWNED BY r, pg_monitor TO q",
      "DependentObject",
      "cannot reassign ownership of objects owned by role pg_monitor because they are required by the database system",
    ],
  ];
  for (const [statement, code, reason] of cases) {
    const found = refused([...setup, statement]);
    assert.equal(found.length, 1, statement);
    assert.equal(found[0]![0], code, statement);
    assert.ok(found[0]![1]!.endsWith(`: ${reason}`), found[0]![1]);
    // Refused: the owner stays, so the role still cannot be dropped.
    assert.equal(refused([...setup, statement, "DROP ROLE r"]).length, 2, statement);
  }
});

test("a migration from a schema with REASSIGN OWNED writes the owners and nothing else", () => {
  const schema = "CREATE TABLE t (a int); CREATE VIEW v AS SELECT 1 AS a;";
  const before = modelOf(schema);
  const after = modelOf(`${schema} REASSIGN OWNED BY CURRENT_USER TO pg_read_all_data;`);
  const up = upMigration(before, after);
  const lines = Effect.runSync(script(up, before, after))
    .split("\n")
    .filter((line) => !["BEGIN;", "COMMIT;", ""].includes(line));
  assert.deepEqual(lines, [
    "ALTER TABLE public.t OWNER TO pg_read_all_data;",
    "ALTER VIEW public.v OWNER TO pg_read_all_data;",
  ]);
});
