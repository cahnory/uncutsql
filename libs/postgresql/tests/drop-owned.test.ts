// ADR 0074 Decision 7.4 and planner decisions H8 and H9 (PGP-07-6): DROP OWNED over the model, the
// cluster state and the data flows.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { classifyFlows, privilegesKey } from "@uncutsql/core";
import type { DatabaseSchema, StatementFlow } from "@uncutsql/core";

import { dialect } from "../src/index.ts";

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
  assert.ok(Result.isFailure(result), statements.at(-1));
  return (
    result.failure as unknown as { diagnostics: { code: string; message: string }[] }
  ).diagnostics.map(({ code, message }) => [code, message]);
};

const flows = (sql: string) =>
  Effect.runSync(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDataFlow!(ast)));

const roles = ["DECLARE EXTERNAL ROLE r", "DECLARE EXTERNAL ROLE q", "DECLARE EXTERNAL ROLE s"];

const names = (database: DatabaseSchema) =>
  [
    ...(database.tables ?? []),
    ...(database.views ?? []),
    ...(database.sequences ?? []),
    ...(database.functions ?? []),
    ...(database.enums ?? []),
    ...(database.types ?? []),
    ...(database.collations ?? []),
  ]
    .map((item) => item.identity.name)
    .toSorted();

const owned = [
  ...roles,
  "CREATE SCHEMA app AUTHORIZATION r",
  "CREATE TABLE app.theirs (a int)",
  "ALTER TABLE app.theirs OWNER TO q",
  "CREATE TABLE t (a serial PRIMARY KEY, b int)",
  "CREATE TYPE e AS ENUM ('x')",
  "CREATE TABLE u (a int REFERENCES t, b e)",
  "CREATE VIEW v AS SELECT a FROM t",
  "CREATE FUNCTION f() RETURNS int LANGUAGE sql AS 'select 1'",
  "ALTER TABLE t OWNER TO r",
  "ALTER TABLE u OWNER TO r",
  "ALTER VIEW v OWNER TO r",
  "ALTER TYPE e OWNER TO r",
  "ALTER FUNCTION f() OWNER TO r",
];

test("objects that depend on one another within the set go together", () => {
  // The other role's table of the owned schema depends on it.
  assert.deepEqual(refused([...owned, "DROP OWNED BY r"]), [
    [
      "DependentObject",
      "DROP OWNED BY r: cannot drop desired object(s) because other objects depend on them (table app.theirs depends on them)",
    ],
  ]);
  // A refused statement changes nothing.
  assert.equal(refused([...owned, "DROP OWNED BY r", "DROP ROLE r"]).length, 2);
  const database = model([...owned, "DROP OWNED BY r CASCADE"]);
  assert.deepEqual(names(database), []);
  assert.deepEqual(
    database.namespaces!.map((item) => item.name),
    ["public"],
  );
  assert.deepEqual(
    names(model([...owned, "DROP TABLE app.theirs", "DROP OWNED BY r RESTRICT"])),
    [],
  );
});

test("a dependent of another role refuses, and goes with CASCADE", () => {
  const setup = [
    ...roles,
    "CREATE TABLE t (a int PRIMARY KEY)",
    "CREATE TYPE e AS ENUM ('x')",
    "CREATE FUNCTION f() RETURNS int LANGUAGE sql AS 'select 1'",
    "ALTER TABLE t OWNER TO r",
    "ALTER TYPE e OWNER TO r",
    "ALTER FUNCTION f() OWNER TO r",
  ];
  for (const [dependent, label] of [
    ["CREATE VIEW v AS SELECT a FROM t", "view v"],
    ["CREATE TABLE u (a int REFERENCES t)", "constraint"],
    ["CREATE TABLE u (a int, b e)", "column b of table u"],
    ["CREATE TABLE u (a int DEFAULT f())", "default value for column a of table u"],
  ] as const) {
    const [found] = refused([...setup, dependent, "DROP OWNED BY r"]);
    assert.equal(found![0], "DependentObject", dependent);
    assert.ok(found![1]!.includes(label), found![1]);
    model([...setup, dependent, "DROP OWNED BY r CASCADE"]);
  }
});

test("a partition of another role goes with its parent", () => {
  const database = model([
    ...roles,
    "CREATE TABLE p (a int) PARTITION BY RANGE (a)",
    "CREATE TABLE c PARTITION OF p FOR VALUES FROM (0) TO (1)",
    "ALTER TABLE p OWNER TO r",
    "DROP OWNED BY r",
  ]);
  assert.deepEqual(database.tables, []);
});

test("the objects without recorded owner are the migration role's, but not public", () => {
  const database = model([...roles, "CREATE TABLE t (a int)", "DROP OWNED BY CURRENT_USER"]);
  assert.deepEqual(database.tables, []);
  assert.deepEqual(
    database.namespaces!.map((item) => item.name),
    ["public"],
  );
});

test("privileges, default privileges, policies, mappings and memberships of the role go", () => {
  const setup = [
    ...roles,
    "CREATE TABLE t (a int)",
    "CREATE DATABASE db",
    "CREATE ROLE made",
    "CREATE ROLE kept",
    "GRANT made TO r",
    "GRANT r TO kept",
    "GRANT SELECT ON t TO r, q",
    "GRANT UPDATE (a) ON t TO r",
    "GRANT CONNECT ON DATABASE db TO r",
    "ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO r, q",
    "ALTER DEFAULT PRIVILEGES FOR ROLE r GRANT SELECT ON TABLES TO q",
    "CREATE POLICY one ON t TO r",
    "CREATE POLICY two ON t TO r, q",
    "CREATE FOREIGN DATA WRAPPER w",
    "CREATE SERVER sv FOREIGN DATA WRAPPER w",
    "CREATE USER MAPPING FOR r SERVER sv",
    "CREATE USER MAPPING FOR q SERVER sv",
  ];
  const database = model([...setup, "DROP OWNED BY r"]);
  const lists = (database.privileges ?? []).map(({ items, target }) => [
    privilegesKey(target),
    items.map(({ grantee }) => grantee).toSorted(),
  ]);
  assert.ok(lists.every(([, grantees]) => !grantees!.includes("r")));
  assert.ok(lists.some(([, grantees]) => grantees!.includes("q")));
  assert.deepEqual(
    database.defaultPrivileges?.map((item) => [
      item.role,
      item.items.some((x) => x.grantee === "r"),
    ]),
    [["CURRENT_USER", false]],
  );
  assert.deepEqual(
    database.policies?.map((item) => [item.name, item.definition["roles"]]),
    [["two", ["q"]]],
  );
  assert.deepEqual(
    database.foreignData?.flatMap((item) => (item.kind === "userMapping" ? [item.role] : [])),
    ["q"],
  );
  const items = database.environment!.databases![0]!.definition["postgresql:privileges"];
  assert.ok(!JSON.stringify(items ?? []).includes('"r"'));
  // Memberships that name `r` as member or granted role stay: it did not grant them.
  assert.ok(JSON.stringify(database.environment!.roles).includes('"member":"r"'));
});

test("memberships the role granted go", () => {
  const database = model([
    ...roles,
    "CREATE ROLE g",
    "CREATE ROLE a",
    "CREATE ROLE b",
    "GRANT g TO a WITH ADMIN OPTION",
    "GRANT g TO b GRANTED BY a",
    "DROP OWNED BY a",
  ]);
  const text = JSON.stringify(database.environment!.roles);
  assert.ok(!text.includes('"member":"b"'));
  assert.ok(text.includes('"member":"a"'));
});

test("extensions of the role go; a member of another's refuses", () => {
  const extension = [...roles, "SET ROLE r", "CREATE EXTENSION hstore", "RESET ROLE"];
  assert.deepEqual(
    model([...extension, "DROP OWNED BY r"]).extensions?.map((item) => item.name),
    ["plpgsql"],
  );
  const member = [
    ...roles,
    "CREATE EXTENSION hstore",
    "CREATE FUNCTION mf() RETURNS int LANGUAGE sql AS 'select 1'",
    "ALTER EXTENSION hstore ADD FUNCTION mf()",
    "ALTER FUNCTION mf() OWNER TO r",
  ];
  for (const statement of ["DROP OWNED BY r", "DROP OWNED BY r CASCADE"]) {
    assert.deepEqual(refused([...member, statement]), [
      [
        "DependentObject",
        "DROP OWNED BY r: cannot drop function mf() because extension hstore requires it",
      ],
    ]);
  }
});

test("roles resolve first, then a predefined role is pinned", () => {
  assert.deepEqual(refused([...roles, "DROP OWNED BY r, nobody"])[0], [
    "UndeclaredRole",
    'DROP OWNED BY r, nobody: role "nobody" does not exist',
  ]);
  assert.deepEqual(refused([...roles, "DROP OWNED BY r, pg_monitor"])[0], [
    "DependentObject",
    "DROP OWNED BY r, pg_monitor: cannot drop objects owned by role pg_monitor because they are required by the database system",
  ]);
});

const tableSteps = (items: readonly StatementFlow[]) =>
  items.flatMap((flow) =>
    flow._tag === "StructureFlow"
      ? flow.steps.filter((step) => step._tag === "TableDropped" || step._tag === "ColumnDropped")
      : [],
  );

test("DROP OWNED gives the steps, costs and loss question of DROP TABLE", () => {
  const setup = [
    ...roles,
    "CREATE TYPE e AS ENUM ('x')",
    "CREATE TABLE t (a int)",
    "CREATE TABLE u (a int, b e)",
    "ALTER TYPE e OWNER TO r",
    "ALTER TABLE t OWNER TO r",
  ].join("; ");
  const ownedFlows = flows(`${setup}; DROP OWNED BY r CASCADE;`);
  const dropFlows = flows(`${setup}; DROP TABLE t; ALTER TABLE u DROP COLUMN b;`);
  const last = ownedFlows.at(-1)!;
  assert.ok(last._tag === "StructureFlow");
  assert.deepEqual(tableSteps([last]), [
    { _tag: "ColumnDropped", column: "b", table: { name: "u", schema: "public" } },
    { _tag: "TableDropped", table: { name: "t", schema: "public" } },
  ]);
  assert.deepEqual(last.costs, (dropFlows.at(-2) as { costs: unknown }).costs);
  const classes = (sql: string) => {
    const before = model([setup]);
    const after = model([setup, sql]);
    return classifyFlows({
      after,
      before,
      decisions: [],
      flows: flows(`${setup}; ${sql}`).slice(parse(setup).length),
      typeChange: dialect.typeChange,
    }).map((item) => item.class);
  };
  assert.deepEqual(classes("DROP OWNED BY r CASCADE"), classes("DROP TABLE t").slice(0, 1));
});
