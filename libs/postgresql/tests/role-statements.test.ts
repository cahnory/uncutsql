// ADR 0074 Decision 4 (PGP-03-2): CREATE, ALTER and DROP ROLE | USER | GROUP, ALTER GROUP … ADD |
// DROP USER and role membership GRANT and REVOKE parse, are written back canonically, and replay
// answers NotModelledYet until PGP-03's later tasks model them.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";

import { schema, toDatabaseSchema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const documents = document(schema, trivia);
const parse = (sql: string) => Effect.runSync(documents.decode(sql));
const encode = (sql: string) => Effect.runSync(documents.encode(parse(sql)));
const failure = (sql: string) => {
  const result = Effect.runSync(Effect.result(documents.decode(sql)));
  assert.ok(Result.isFailure(result), `${sql} is rejected`);
  return String(result.failure);
};

// The probes of the syntax coverage catalog (apps/syntax-coverage/catalogs/postgresql/objects.ts),
// copied: a package does not import another one's private files.
/** Section `ROLE, USER, GROUP`. */
const roleProbes = [
  "CREATE ROLE cov_obj_role",
  `CREATE ROLE "cov_obj_role"`,
  "CREATE ROLE cov_obj_role WITH LOGIN",
  "CREATE ROLE cov_obj_role WITH LOGIN CREATEDB CONNECTION LIMIT 3",
  "CREATE ROLE cov_obj_role LOGIN NOINHERIT",
  "CREATE ROLE cov_obj_role SUPERUSER",
  "CREATE ROLE cov_obj_role NOSUPERUSER",
  "CREATE ROLE cov_obj_role CREATEDB",
  "CREATE ROLE cov_obj_role NOCREATEDB",
  "CREATE ROLE cov_obj_role CREATEROLE",
  "CREATE ROLE cov_obj_role NOCREATEROLE",
  "CREATE ROLE cov_obj_role INHERIT",
  "CREATE ROLE cov_obj_role NOINHERIT",
  "CREATE ROLE cov_obj_role LOGIN",
  "CREATE ROLE cov_obj_role NOLOGIN",
  "CREATE ROLE cov_obj_role REPLICATION",
  "CREATE ROLE cov_obj_role NOREPLICATION",
  "CREATE ROLE cov_obj_role BYPASSRLS",
  "CREATE ROLE cov_obj_role NOBYPASSRLS",
  "CREATE ROLE cov_obj_role CONNECTION LIMIT 5",
  "CREATE ROLE cov_obj_role CONNECTION LIMIT -1",
  "CREATE ROLE cov_obj_role PASSWORD 'obj_secret'",
  "CREATE ROLE cov_obj_role ENCRYPTED PASSWORD 'obj_secret'",
  "CREATE ROLE cov_obj_role PASSWORD NULL",
  "CREATE ROLE cov_obj_role VALID UNTIL '2100-01-01'",
  "CREATE ROLE cov_obj_role VALID UNTIL 'infinity'",
  "CREATE ROLE cov_obj_role IN ROLE cov_obj_m1",
  "CREATE ROLE cov_obj_role IN ROLE cov_obj_m1, cov_obj_m2",
  "CREATE ROLE cov_obj_role IN GROUP cov_obj_m1",
  "CREATE ROLE cov_obj_role ROLE cov_obj_m1",
  "CREATE ROLE cov_obj_role ROLE cov_obj_m1, cov_obj_m2",
  "CREATE ROLE cov_obj_role USER cov_obj_m1",
  "CREATE ROLE cov_obj_role ADMIN cov_obj_m1",
  "CREATE ROLE cov_obj_role WITH ADMIN cov_obj_m1, cov_obj_m2",
  "CREATE ROLE cov_obj_role SYSID 4242",
  "CREATE USER cov_obj_role",
  "CREATE USER cov_obj_role WITH PASSWORD 'obj_secret' VALID UNTIL '2100-01-01'",
  "CREATE USER cov_obj_role NOLOGIN IN GROUP cov_obj_m1 SYSID 4242",
  "CREATE GROUP cov_obj_role",
  "CREATE GROUP cov_obj_role WITH USER cov_obj_m1",
  "CREATE GROUP cov_obj_role NOINHERIT IN ROLE cov_obj_m1 ADMIN cov_obj_m2",
  "ALTER ROLE cov_obj_role SUPERUSER",
  "ALTER ROLE cov_obj_role NOSUPERUSER",
  "ALTER ROLE cov_obj_role CREATEDB",
  "ALTER ROLE cov_obj_role NOCREATEDB",
  "ALTER ROLE cov_obj_role CREATEROLE",
  "ALTER ROLE cov_obj_role NOCREATEROLE",
  "ALTER ROLE cov_obj_role INHERIT",
  "ALTER ROLE cov_obj_role NOINHERIT",
  "ALTER ROLE cov_obj_role LOGIN",
  "ALTER ROLE cov_obj_role NOLOGIN",
  "ALTER ROLE cov_obj_role REPLICATION",
  "ALTER ROLE cov_obj_role NOREPLICATION",
  "ALTER ROLE cov_obj_role BYPASSRLS",
  "ALTER ROLE cov_obj_role NOBYPASSRLS",
  "ALTER ROLE cov_obj_role CONNECTION LIMIT 5",
  "ALTER ROLE cov_obj_role PASSWORD 'obj_secret'",
  "ALTER ROLE cov_obj_role ENCRYPTED PASSWORD 'obj_secret'",
  "ALTER ROLE cov_obj_role PASSWORD NULL",
  "ALTER ROLE cov_obj_role VALID UNTIL '2100-01-01'",
  "ALTER ROLE cov_obj_role WITH LOGIN CONNECTION LIMIT 2",
  "ALTER ROLE CURRENT_ROLE CREATEDB",
  "ALTER ROLE CURRENT_USER WITH CREATEROLE",
  "ALTER ROLE SESSION_USER INHERIT",
  "ALTER ROLE cov_obj_role RENAME TO cov_obj_role2",
  "ALTER ROLE cov_obj_role SET work_mem TO '4MB'",
  "ALTER ROLE cov_obj_role SET work_mem = '4MB'",
  "ALTER ROLE cov_obj_role SET work_mem TO DEFAULT",
  "ALTER ROLE cov_obj_role SET work_mem = DEFAULT",
  "ALTER ROLE cov_obj_role SET work_mem FROM CURRENT",
  "ALTER ROLE cov_obj_role RESET work_mem",
  "ALTER ROLE cov_obj_role RESET ALL",
  "ALTER ROLE cov_obj_role IN DATABASE template1 SET work_mem = '4MB'",
  "ALTER ROLE cov_obj_role IN DATABASE template1 SET work_mem FROM CURRENT",
  "ALTER ROLE cov_obj_role IN DATABASE template1 RESET work_mem",
  "ALTER ROLE cov_obj_role IN DATABASE template1 RESET ALL",
  "ALTER ROLE ALL SET work_mem = '4MB'",
  "ALTER ROLE ALL IN DATABASE template1 SET work_mem = '4MB'",
  "ALTER ROLE CURRENT_USER SET work_mem = '4MB'",
  "ALTER ROLE CURRENT_ROLE IN DATABASE template1 RESET work_mem",
  "ALTER ROLE SESSION_USER RESET ALL",
  "ALTER USER cov_obj_role WITH NOLOGIN",
  "ALTER USER cov_obj_role CONNECTION LIMIT 1 VALID UNTIL 'infinity'",
  "ALTER USER CURRENT_USER INHERIT",
  "ALTER USER cov_obj_role RENAME TO cov_obj_role2",
  "ALTER USER cov_obj_role SET work_mem TO '4MB'",
  "ALTER USER cov_obj_role IN DATABASE template1 SET work_mem FROM CURRENT",
  "ALTER USER cov_obj_role RESET work_mem",
  "ALTER USER cov_obj_role RESET ALL",
  "ALTER USER ALL IN DATABASE template1 RESET ALL",
  "ALTER GROUP cov_obj_role ADD USER cov_obj_m1",
  "ALTER GROUP cov_obj_role ADD USER cov_obj_m1, cov_obj_m2",
  "ALTER GROUP cov_obj_role DROP USER cov_obj_m1",
  "ALTER GROUP cov_obj_role DROP USER cov_obj_m1, cov_obj_m2",
  "ALTER GROUP CURRENT_USER ADD USER cov_obj_m1",
  "ALTER GROUP CURRENT_ROLE DROP USER cov_obj_m1",
  "ALTER GROUP SESSION_USER DROP USER cov_obj_m2",
  "ALTER GROUP cov_obj_role RENAME TO cov_obj_role2",
  "DROP ROLE cov_obj_role",
  "DROP ROLE IF EXISTS cov_obj_role",
  "DROP ROLE cov_obj_role, cov_obj_m1",
  "DROP USER cov_obj_role",
  "DROP USER IF EXISTS cov_obj_role, cov_obj_m1",
  "DROP GROUP cov_obj_role",
  "DROP GROUP IF EXISTS cov_obj_role, cov_obj_m1",
];
/** The membership items of section `GRANT`. */
const membershipGrants = [
  "GRANT cov_obj_m1 TO cov_obj_g",
  "GRANT cov_obj_m1, cov_obj_m2 TO cov_obj_g, CURRENT_ROLE",
  "GRANT cov_obj_m1 TO CURRENT_USER",
  "GRANT cov_obj_m1 TO SESSION_USER",
  "GRANT cov_obj_m1 TO cov_obj_g WITH ADMIN OPTION",
  "GRANT cov_obj_m1 TO cov_obj_g WITH ADMIN TRUE",
  "GRANT cov_obj_m1 TO cov_obj_g WITH ADMIN FALSE",
  "GRANT cov_obj_m1 TO cov_obj_g WITH INHERIT OPTION",
  "GRANT cov_obj_m1 TO cov_obj_g WITH INHERIT TRUE",
  "GRANT cov_obj_m1 TO cov_obj_g WITH INHERIT FALSE",
  "GRANT cov_obj_m1 TO cov_obj_g WITH SET OPTION",
  "GRANT cov_obj_m1 TO cov_obj_g WITH SET TRUE",
  "GRANT cov_obj_m1 TO cov_obj_g WITH SET FALSE",
  "GRANT cov_obj_m1 TO cov_obj_g GRANTED BY CURRENT_USER",
  "GRANT cov_obj_m1 TO cov_obj_g WITH ADMIN OPTION GRANTED BY CURRENT_ROLE",
];
/** The membership items of section `REVOKE`. */
const membershipRevokes = [
  "REVOKE cov_obj_m1 FROM cov_obj_g",
  "REVOKE cov_obj_m1, cov_obj_m2 FROM cov_obj_g, CURRENT_USER",
  "REVOKE cov_obj_m1 FROM cov_obj_g GRANTED BY CURRENT_USER",
  "REVOKE cov_obj_m1 FROM cov_obj_g CASCADE",
  "REVOKE cov_obj_m1 FROM cov_obj_g RESTRICT",
  "REVOKE ADMIN OPTION FOR cov_obj_m1 FROM cov_obj_g",
  "REVOKE INHERIT OPTION FOR cov_obj_m1 FROM cov_obj_g",
  "REVOKE SET OPTION FOR cov_obj_m1, cov_obj_m2 FROM cov_obj_g CASCADE",
];

test("every role and membership probe parses and is written back canonically", () => {
  for (const sql of [...roleProbes, ...membershipGrants, ...membershipRevokes]) {
    const written = encode(sql);
    // A quoted name that needs no quotes and the default `RESTRICT` are not written.
    assert.equal(
      written,
      `${sql.replace(/ RESTRICT$/, "").replace('"cov_obj_role"', "cov_obj_role")};`,
      sql,
    );
    // Canonical: writing what was written changes nothing.
    assert.equal(encode(written), written, sql);
  }
});

test("quoted names are folded and written as needed", () => {
  assert.equal(encode(`CREATE ROLE "cov_obj_role"`), "CREATE ROLE cov_obj_role;");
  assert.equal(encode(`CREATE ROLE "Mixed" WITH LOGIN`), `CREATE ROLE "Mixed" WITH LOGIN;`);
});

test("the written kind, options and their order are kept", () => {
  const [create] = parse(
    "CREATE USER r WITH NOLOGIN LOGIN IN GROUP a ROLE b USER c ADMIN d SYSID 7",
  );
  assert.deepEqual(create, {
    _tag: "CreateRole",
    kind: "USER",
    name: "r",
    options: [
      { _tag: "Attribute", name: "NOLOGIN" },
      { _tag: "Attribute", name: "LOGIN" },
      { _tag: "InRole", group: true, roles: ["a"] },
      { _tag: "Members", roles: ["b"] },
      { _tag: "Members", roles: ["c"], user: true },
      { _tag: "Admin", roles: ["d"] },
      { _tag: "SysId", value: "7" },
    ],
    with: true,
  });
  const [password] = parse("ALTER ROLE r PASSWORD NULL");
  assert.deepEqual(password, {
    _tag: "AlterRole",
    kind: "ROLE",
    options: [{ _tag: "Password" }],
    role: "r",
  });
  // Conflicting and repeated options are read; replay refuses them.
  assert.equal(encode("CREATE ROLE r LOGIN NOLOGIN LOGIN"), "CREATE ROLE r LOGIN NOLOGIN LOGIN;");
});

test("ALTER ROLE forms: ALL, IN DATABASE, SET and RESET", () => {
  const [all] = parse("ALTER ROLE ALL IN DATABASE d SET work_mem TO DEFAULT");
  assert.deepEqual(all, {
    _tag: "AlterRoleSetting",
    all: true,
    database: "d",
    kind: "ROLE",
    setting: { _tag: "SetDefault", name: "work_mem", operator: "TO" },
  });
  const [current] = parse("ALTER USER CURRENT_USER RESET ALL");
  assert.deepEqual(current, {
    _tag: "AlterRoleSetting",
    kind: "USER",
    role: "CURRENT_USER",
    setting: { _tag: "ResetAll" },
  });
  assert.equal(
    encode("ALTER ROLE r SET search_path TO a, 'b', 3"),
    "ALTER ROLE r SET search_path TO a, 'b', 3;",
  );
  assert.equal(encode("ALTER ROLE r RESET a.b"), "ALTER ROLE r RESET a.b;");
});

test("membership: PUBLIC is a role name, the words of a privilege name roles", () => {
  const [grant] = parse(
    "GRANT a, select TO PUBLIC WITH SET FALSE, INHERIT TRUE GRANTED BY CURRENT_USER",
  );
  assert.deepEqual(grant, {
    _tag: "GrantRole",
    grantedBy: "CURRENT_USER",
    grantees: ["public"],
    options: [
      { name: "SET", value: "FALSE" },
      { name: "INHERIT", value: "TRUE" },
    ],
    roles: ["a", "select"],
  });
  assert.equal(encode("GRANT references TO a"), 'GRANT "references" TO a;');
  const [revoke] = parse("REVOKE SET OPTION FOR a FROM b CASCADE");
  assert.deepEqual(revoke, {
    _tag: "RevokeRole",
    cascade: true,
    grantees: ["b"],
    optionFor: "SET",
    roles: ["a"],
  });
});

test("forms PostgreSQL refuses, or that are another roadmap's, do not parse", () => {
  for (const sql of [
    "ALTER ROLE IF EXISTS r LOGIN",
    "ALTER ROLE r SYSID 1",
    "ALTER ROLE r IN ROLE a",
    "ALTER ROLE r ROLE a",
    "ALTER ROLE r ADMIN a",
    "ALTER ROLE r USER a",
    "ALTER ROLE ALL LOGIN",
    "ALTER ROLE ALL RENAME TO x",
    "ALTER ROLE r IN DATABASE d LOGIN",
    "ALTER GROUP g LOGIN",
    "ALTER GROUP g SET work_mem TO 1",
    "ALTER GROUP g ADD ROLE a",
    "CREATE ROLE r IN",
    "CREATE ROLE r CONNECTION LIMIT x",
    "DROP ROLE",
    "GRANT r TO GROUP g",
    "GRANT r TO",
    "GRANT r TO g WITH GRANT OPTION",
    "GRANT r TO g WITH ADMIN",
    "GRANT r TO g WITH CREATEDB OPTION",
    "REVOKE r FROM GROUP g",
    "REVOKE GRANT OPTION FOR r FROM g",
    "REVOKE CREATEDB OPTION FOR r FROM g",
    "GRANT SELECT ON t TO r",
    "GRANT ALL ON t TO r",
    "GRANT SELECT (a) ON t TO r",
    "REVOKE SELECT ON t FROM r",
    "REVOKE ALL ON t FROM r",
  ]) {
    failure(sql);
  }
});

test("CREATE, ALTER and DROP USER MAPPING still parse as user mappings", () => {
  for (const sql of [
    "CREATE USER MAPPING FOR CURRENT_USER SERVER s",
    "CREATE USER MAPPING FOR u SERVER s OPTIONS (a 'b')",
    "ALTER USER MAPPING FOR PUBLIC SERVER s OPTIONS (SET a 'c')",
    "DROP USER MAPPING IF EXISTS FOR u SERVER s",
  ]) {
    const [statement] = parse(sql);
    assert.match(statement!._tag, /UserMapping$/, sql);
    assert.equal(encode(sql), `${sql};`);
  }
});

test("replay answers NotModelledYet and changes nothing", () => {
  for (const sql of [
    "CREATE ROLE r",
    "ALTER USER r LOGIN",
    "ALTER ROLE r RENAME TO s",
    "ALTER ROLE ALL SET work_mem TO 1",
    "ALTER GROUP g ADD USER r",
    "DROP GROUP IF EXISTS g",
    "GRANT a TO b",
    "REVOKE a FROM b",
  ]) {
    const result = Effect.runSync(Effect.result(toDatabaseSchema(parse(sql))));
    assert.ok(Result.isFailure(result), sql);
    const diagnostics = result.failure.diagnostics.map((item) => [item.code, item.message]);
    assert.equal(diagnostics.length, 1, sql);
    assert.equal(diagnostics[0]![0], "NotModelledYet", sql);
    assert.match(diagnostics[0]![1]!, /: role statements are not modelled yet$/, sql);
  }
  const tables = Effect.runSync(toDatabaseSchema(parse("CREATE TABLE t (a int)")));
  assert.deepEqual(
    tables.tables.map((table) => table.name),
    ["t"],
  );
});
