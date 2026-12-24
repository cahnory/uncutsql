// ADR 0074 Decisions 3.4, 4.1, 4.2 and 4.4: CREATE ROLE, ALTER ROLE and DROP ROLE in the cluster
// state of replay. `native/roles.ts` checks the same refusals on PostgreSQL 18.7.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import { checkManagedScope } from "@uncutsql/core";
import type { DatabaseExternals, ExternalUse } from "@uncutsql/core";

import { toDataFlow } from "../src/database.ts";
import {
  canonicalDatabaseSchema,
  languageService,
  schema,
  toDatabaseSchema,
} from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);
const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));

const model = (sql: string) => Effect.runSync(toDatabaseSchema(parse(sql)));

const refused = (sql: string, externals?: DatabaseExternals) => {
  const result = Effect.runSync(
    Effect.result(
      toDatabaseSchema(parse(sql), "after", externals === undefined ? {} : { externals }),
    ),
  );
  return Result.isSuccess(result)
    ? []
    : result.failure.diagnostics.map((item) => [item.code, item.message]);
};

const definitions = (sql: string) =>
  Object.fromEntries(
    (model(sql).environment?.roles ?? []).map(({ definition, name }) => [name, definition]),
  );

const changes = (sql: string) =>
  (model(sql).environment?.changes ?? []).map(({ action, name }) => `${action} ${name}`);

const bob = "DECLARE EXTERNAL ROLE bob;";

test("CREATE ROLE keeps the attributes, and never the password's text", () => {
  const sql =
    "CREATE ROLE a; CREATE USER b PASSWORD 'secret' CONNECTION LIMIT 3 VALID UNTIL '2100-01-01' SYSID 4";
  const defaults = {
    "postgresql:bypassrls": false,
    "postgresql:connectionLimit": -1,
    "postgresql:createdb": false,
    "postgresql:createrole": false,
    "postgresql:inherit": true,
    "postgresql:login": false,
    "postgresql:password": "null",
    "postgresql:replication": false,
    "postgresql:superuser": false,
  };
  assert.deepEqual(definitions(sql), {
    a: defaults,
    b: {
      ...defaults,
      "postgresql:connectionLimit": 3,
      "postgresql:login": true,
      "postgresql:password": "set",
      "postgresql:validUntil": "2100-01-01",
    },
  });
  assert.doesNotMatch(JSON.stringify(model(sql)), /secret/);
  assert.deepEqual(changes(sql), ["create a", "create b"]);
});

test("ALTER ROLE changes a created role, and records the change of any other", () => {
  const sql = `${bob} CREATE ROLE a; ALTER ROLE a LOGIN NOINHERIT PASSWORD '';
    ALTER USER bob NOLOGIN; ALTER ROLE CURRENT_USER CREATEDB; ALTER ROLE pgr_a LOGIN`;
  assert.deepEqual(refused(sql), [
    ["UndeclaredRole", 'ALTER ROLE pgr_a: role "pgr_a" does not exist'],
  ]);
  const accepted = sql.slice(0, sql.lastIndexOf(";"));
  assert.equal(definitions(accepted)["a"]?.["postgresql:login"], true);
  assert.equal(definitions(accepted)["a"]?.["postgresql:inherit"], false);
  assert.equal(definitions(accepted)["bob"], undefined);
  assert.deepEqual(changes(accepted), ["create a", "alter a", "alter bob", "alter CURRENT_USER"]);
  assert.deepEqual(toFlows(accepted), true);
});

const toFlows = (sql: string) => Effect.runSync(toDataFlow(parse(sql))).length > 0;

test("the lists of CREATE ROLE create memberships", () => {
  const found = definitions(`${bob} CREATE ROLE g NOINHERIT;
    CREATE ROLE a IN ROLE g ADMIN bob ROLE bob, CURRENT_USER`);
  const row = (role: string, member: string, admin: boolean, inherit?: boolean) => ({
    admin,
    grantor: "CURRENT_USER",
    ...(inherit === undefined ? {} : { inherit }),
    member,
    role,
    set: true,
  });
  assert.deepEqual(found["a"]?.["postgresql:memberships"], [
    row("a", "CURRENT_USER", false),
    row("a", "bob", true),
    row("g", "a", false, true),
  ]);
  assert.deepEqual(found["g"]?.["postgresql:memberships"], [row("g", "a", false, true)]);
});

test("role statements are refused as PostgreSQL refuses them", () => {
  for (const [sql, code, message] of [
    ["CREATE ROLE a LOGIN NOLOGIN", "IncompatibleChange", "conflicting or redundant options"],
    ["CREATE ROLE a CONNECTION LIMIT -2", "IncompatibleChange", "invalid connection limit: -2"],
    ["CREATE ROLE none", "IncompatibleChange", 'role name "none" is reserved'],
    [
      "CREATE GROUP pg_a",
      "IncompatibleChange",
      'role name "pg_a" is reserved. Role names starting with "pg_" are reserved.',
    ],
    [`${bob} CREATE ROLE bob`, "DuplicateRole", 'role "bob" already exists'],
    ["CREATE ROLE a; CREATE ROLE a", "DuplicateRole", 'role "a" already exists'],
    ["CREATE ROLE a ROLE a", "IncompatibleChange", 'role "a" is a member of role "a"'],
    ["CREATE ROLE a IN ROLE b", "UndeclaredRole", 'role "b" does not exist'],
    [
      "ALTER ROLE pg_monitor LOGIN",
      "IncompatibleChange",
      'role name "pg_monitor" is reserved. Cannot alter reserved roles.',
    ],
    ["ALTER ROLE public LOGIN", "UndeclaredRole", 'role "public" does not exist'],
    [
      "ALTER ROLE CURRENT_USER RENAME TO a",
      "IncompatibleChange",
      "CURRENT_USER cannot be used as a role name here",
    ],
    [`${bob} CREATE ROLE a; ALTER ROLE a RENAME TO bob`, "DuplicateRole", "already exists"],
    ["DROP ROLE a", "UndeclaredRole", 'role "a" does not exist'],
    [
      "DROP ROLE IF EXISTS public",
      "IncompatibleChange",
      "cannot use special role specifier in DROP ROLE",
    ],
    [
      "DROP ROLE pg_monitor",
      "DependentObject",
      "cannot drop role pg_monitor because it is required by the database system",
    ],
  ] as const) {
    const found = refused(sql);
    assert.equal(found.length, 1, `${sql}: ${JSON.stringify(found)}`);
    assert.equal(found[0]![0], code, sql);
    assert.ok(found[0]![1]!.includes(message), `${sql}: ${found[0]![1]}`);
  }
  assert.deepEqual(refused("DROP ROLE IF EXISTS a, pg_b"), []);
  assert.deepEqual(refused('CREATE ROLE "PG_FOO"'), []);
});

test("a refused statement changes nothing", () => {
  const sql = "CREATE ROLE a; CREATE ROLE b IN ROLE a, missing; CREATE ROLE b; DROP ROLE a, b, c";
  assert.deepEqual(
    refused(sql).map(([code]) => code),
    ["UndeclaredRole", "UndeclaredRole"],
  );
});

test("a rename follows owners, policy roles and user mappings", () => {
  const renamed = model(`CREATE ROLE a; CREATE ROLE z;
    CREATE SCHEMA s AUTHORIZATION a; CREATE TABLE t (x int); ALTER TABLE t OWNER TO a;
    CREATE VIEW v AS SELECT x FROM t; ALTER VIEW v OWNER TO a;
    CREATE COLLATION co FROM "C"; ALTER COLLATION co OWNER TO a;
    CREATE FOREIGN DATA WRAPPER w; CREATE SERVER sv FOREIGN DATA WRAPPER w;
    CREATE USER MAPPING FOR a SERVER sv; CREATE PUBLICATION pu; ALTER PUBLICATION pu OWNER TO a;
    CREATE POLICY p ON t TO z, a; ALTER ROLE a RENAME TO zz; ALTER USER MAPPING FOR zz SERVER sv OPTIONS (u 'v')`);
  const written = JSON.stringify({ ...renamed, environment: undefined });
  assert.doesNotMatch(written, /"a"/);
  assert.equal(renamed.tables[0]!.options?.["postgresql:owner"], "zz");
  assert.equal(
    renamed.namespaces?.find((item) => item.name === "s")?.options["postgresql:owner"],
    "zz",
  );
  assert.equal(renamed.collations?.[0]?.definition["owner"], "zz");
  assert.equal(renamed.publications?.[0]?.definition["postgresql:owner"], "zz");
  assert.deepEqual(renamed.policies?.[0]?.definition["roles"], ["z", "zz"]);
  assert.deepEqual(
    renamed.environment?.roles?.map((item) => item.name),
    ["z", "zz"],
  );
});

test("DROP ROLE names the first dependent", () => {
  for (const [sql, dependent] of [
    ["CREATE TABLE t (x int); ALTER TABLE t OWNER TO a", "owner of table t"],
    ["CREATE SCHEMA s AUTHORIZATION a", "owner of schema s"],
    ["CREATE TABLE t (x int); CREATE POLICY p ON t TO a", "target of policy p on table t"],
    [
      "CREATE FOREIGN DATA WRAPPER w; CREATE SERVER s FOREIGN DATA WRAPPER w; CREATE USER MAPPING FOR a SERVER s",
      "owner of user mapping for a on server s",
    ],
  ] as const) {
    assert.deepEqual(refused(`CREATE ROLE a; ${sql}; DROP ROLE a`), [
      [
        "DependentObject",
        `DROP ROLE a: role "a" cannot be dropped because some objects depend on it (${dependent})`,
      ],
    ]);
  }
});

test("an external role dropped or renamed away no longer resolves", () => {
  const table = `${bob} CREATE TABLE t (x int);`;
  const gone = [["UndeclaredRole", 'ALTER TABLE t OWNER TO: role "bob" does not exist']];
  assert.deepEqual(refused(`${table} DROP ROLE bob; ALTER TABLE t OWNER TO bob`), gone);
  assert.deepEqual(
    refused(`${table} ALTER ROLE bob RENAME TO rob; ALTER TABLE t OWNER TO bob`),
    gone,
  );
  assert.deepEqual(
    refused(`${table} ALTER TABLE t OWNER TO bob; ALTER ROLE bob RENAME TO rob;
      ALTER TABLE t OWNER TO rob; CREATE ROLE bob; ALTER TABLE t OWNER TO bob`),
    [],
  );
  assert.deepEqual(definitions(`${bob} ALTER ROLE bob RENAME TO rob`), { rob: {} });

  const uses: ExternalUse[] = [];
  Effect.runSync(
    toDatabaseSchema(parse(`${bob} DROP ROLE bob`), "after", {
      onExternalUse: (use) => uses.push(use),
    }),
  );
  assert.equal(uses.length, 1);
});

test("canonical models drop the environment, and a schema file may not create a role", () => {
  const built = model("CREATE ROLE a");
  assert.equal(Effect.runSync(canonicalDatabaseSchema(built)).environment, undefined);
  assert.deepEqual(
    checkManagedScope(built).map((item) => item.code),
    ["UnmanagedClusterObject"],
  );
});

test("the language service reads a created role", () => {
  const source = "CREATE ROLE a; CREATE SCHEMA s AUTHORIZATION a;";
  assert.deepEqual(languageService.analyze(source).diagnostics, []);
});

test("COMMENT and SECURITY LABEL ON ROLE are kept by a created role (Decision 4.5)", () => {
  const sql = `${bob} CREATE ROLE a; COMMENT ON ROLE a IS 'one';
    SECURITY LABEL FOR p ON ROLE a IS 'x'; SECURITY LABEL ON ROLE a IS '';
    COMMENT ON ROLE bob IS 'b'; COMMENT ON ROLE pg_monitor IS 'm';
    SECURITY LABEL ON ROLE bob IS 'b'`;
  assert.equal(definitions(sql)["a"]?.["postgresql:comment"], "one");
  assert.deepEqual(definitions(sql)["a"]?.["postgresql:securityLabels"], [
    { label: "" },
    { label: "x", provider: "p" },
  ]);
  assert.equal(definitions(sql)["bob"], undefined);
  assert.deepEqual(changes(sql), [
    "create a",
    "alter a",
    "alter a",
    "alter a",
    "alter bob",
    "alter pg_monitor",
    "alter bob",
  ]);
  assert.equal(model(sql).securityLabels, undefined);
  const renamed = `${sql}; ALTER ROLE a RENAME TO c`;
  assert.equal(definitions(renamed)["c"]?.["postgresql:comment"], "one");
  for (const removal of ["NULL", "''"]) {
    const removed = `${sql}; COMMENT ON ROLE a IS ${removal};
      SECURITY LABEL FOR p ON ROLE a IS NULL; SECURITY LABEL ON ROLE a IS NULL`;
    assert.equal(definitions(removed)["a"]?.["postgresql:comment"], undefined);
    assert.equal(definitions(removed)["a"]?.["postgresql:securityLabels"], undefined);
  }
});

test("COMMENT and SECURITY LABEL ON ROLE refuse a missing role", () => {
  assert.deepEqual(
    refused(`COMMENT ON ROLE a IS 'x'; SECURITY LABEL ON ROLE public IS 'x';
      COMMENT ON ROLE "CURRENT_USER" IS 'x'; CREATE ROLE a`),
    [
      ["UndeclaredRole", 'COMMENT ON ROLE a: role "a" does not exist; a is declared later'],
      ["UndeclaredRole", 'SECURITY LABEL ON ROLE public: role "public" does not exist'],
      ["UndeclaredRole", 'COMMENT ON ROLE CURRENT_USER: role "CURRENT_USER" does not exist'],
    ],
  );
});

test("a migration's CREATE ROLE of a role declared external is DuplicateRole", () => {
  assert.deepEqual(
    refused("CREATE ROLE a", { roles: [{ name: "a" }] }).map(([code]) => code),
    ["DuplicateRole"],
  );
});

test("a migration's CREATE TABLESPACE of a tablespace declared external is DuplicateTablespace", () => {
  assert.deepEqual(
    refused("CREATE TABLESPACE s LOCATION '/x'", { tables: [], tablespaces: [{ name: "s" }] }).map(
      ([code]) => code,
    ),
    ["DuplicateTablespace"],
  );
});
