// ADR 0074 Decision 8.4 (PGP-04-6): GRANT and REVOKE ON DATABASE, TABLESPACE and PARAMETER in the
// cluster state of replay. `native/cluster-privileges.ts` compares them with PostgreSQL 18.7.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";

import { schema, toDatabaseSchema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);
const replay = (sql: string) => toDatabaseSchema(Effect.runSync(schemaDocument.decode(sql)));
const model = (sql: string) => Effect.runSync(replay(sql));
const environment = (sql: string) => model(sql).environment!;

const refused = (sql: string) => {
  const result = Effect.runSync(Effect.result(replay(sql)));
  return Result.isSuccess(result)
    ? []
    : result.failure.diagnostics.map((item) => [item.code, item.message]);
};

interface Item {
  readonly grantable: boolean;
  readonly grantee: string;
  readonly grantor: string;
  readonly privilege: string;
}

/** The list of the object `name`, each item `grantee=PRIVILEGE[*]/grantor`. */
const listOf = (
  sql: string,
  kind: "databases" | "parameters" | "tablespaces",
  name: string,
): readonly string[] | undefined => {
  const items = environment(sql)[kind]?.find((item) => item.name === name)?.definition[
    "postgresql:privileges"
  ] as unknown as readonly Item[] | undefined;
  return items?.map(
    ({ grantable, grantee, grantor, privilege }) =>
      `${grantee}=${privilege}${grantable ? "*" : ""}/${grantor}`,
  );
};

const roles = "CREATE ROLE a; CREATE ROLE b";
const created = `${roles}; CREATE DATABASE d; CREATE TABLESPACE t LOCATION '/x'`;

test("a created object starts from the default, which leaves no list", () => {
  const granted = `${created}; GRANT CREATE ON DATABASE d TO a WITH GRANT OPTION`;
  assert.deepEqual(listOf(granted, "databases", "d"), [
    "CURRENT_USER=CONNECT/CURRENT_USER",
    "CURRENT_USER=CREATE/CURRENT_USER",
    "CURRENT_USER=TEMPORARY/CURRENT_USER",
    "a=CREATE*/CURRENT_USER",
    "public=CONNECT/CURRENT_USER",
    "public=TEMPORARY/CURRENT_USER",
  ]);
  assert.equal(listOf(`${granted}; REVOKE ALL ON DATABASE d FROM a`, "databases", "d"), undefined);
  assert.equal(
    listOf(
      `${created}; REVOKE TEMP ON DATABASE d FROM PUBLIC; GRANT TEMP ON DATABASE d TO PUBLIC`,
      "databases",
      "d",
    ),
    undefined,
  );
  assert.deepEqual(
    listOf(`${created}; REVOKE ALL ON DATABASE d FROM PUBLIC, CURRENT_USER`, "databases", "d"),
    [],
  );
  assert.deepEqual(listOf(`${created}; GRANT ALL ON TABLESPACE t TO PUBLIC`, "tablespaces", "t"), [
    "CURRENT_USER=CREATE/CURRENT_USER",
    "public=CREATE/CURRENT_USER",
  ]);
});

test("the grantor is the owner, and an owner change moves its items", () => {
  const sql = `${roles}; CREATE DATABASE d OWNER a; GRANT CONNECT ON DATABASE d TO b`;
  assert.ok(listOf(sql, "databases", "d")!.includes("b=CONNECT/a"));
  assert.deepEqual(listOf(`${sql}; ALTER DATABASE d OWNER TO b`, "databases", "d"), undefined);
  assert.deepEqual(
    listOf(
      `${created}; GRANT CREATE ON TABLESPACE t TO a; ALTER TABLESPACE t OWNER TO b`,
      "tablespaces",
      "t",
    ),
    ["a=CREATE/b", "b=CREATE/b"],
  );
});

test("of other objects and of parameters only what was granted is known", () => {
  const external = `${roles}; DECLARE EXTERNAL DATABASE e; DECLARE EXTERNAL TABLESPACE u`;
  const sql = `${external}; GRANT CONNECT ON DATABASE e, postgres TO a;
    GRANT CREATE ON TABLESPACE u, pg_default TO a;
    GRANT SET ON PARAMETER Block_Size, DateStyle, nosuch.thing TO a`;
  for (const name of ["e", "postgres"]) {
    assert.deepEqual(listOf(sql, "databases", name), ["a=CONNECT/CURRENT_USER"]);
  }
  for (const name of ["u", "pg_default"]) {
    assert.deepEqual(listOf(sql, "tablespaces", name), ["a=CREATE/CURRENT_USER"]);
  }
  assert.deepEqual(
    environment(sql).parameters!.map((item) => item.name),
    ["block_size", "datestyle", "nosuch.thing"],
  );
  const revoked = `${sql}; REVOKE CONNECT ON DATABASE e, postgres FROM a;
    REVOKE CREATE ON TABLESPACE u, pg_default FROM a;
    REVOKE ALL ON PARAMETER block_size, datestyle, nosuch.thing FROM a`;
  assert.equal(environment(revoked).databases, undefined);
  assert.equal(environment(revoked).tablespaces, undefined);
  assert.equal(environment(revoked).parameters, undefined);
  assert.equal(
    environment(`${external}; REVOKE CONNECT ON DATABASE e FROM a`).databases,
    undefined,
  );
});

test("a renamed object replay did not create stays when nothing is left to know", () => {
  for (const [sql, kind] of [
    [
      `${roles}; DECLARE EXTERNAL DATABASE e; ALTER DATABASE e RENAME TO f;
        GRANT CONNECT ON DATABASE f TO a; REVOKE CONNECT ON DATABASE f FROM a`,
      "databases",
    ],
    [
      `${roles}; ALTER TABLESPACE pg_default RENAME TO f;
        GRANT CREATE ON TABLESPACE f TO a; REVOKE CREATE ON TABLESPACE f FROM a`,
      "tablespaces",
    ],
  ] as const) {
    assert.deepEqual(environment(sql)[kind], [{ definition: {}, name: "f" }], sql);
  }
});

test("a parameter keeps one entry, named as ALTER SYSTEM names it while it has a value", () => {
  const sql = `${roles}; GRANT SET ON PARAMETER datestyle TO a; ALTER SYSTEM SET DateStyle = 'iso'`;
  assert.deepEqual(
    environment(sql).parameters!.map((item) => [item.name, Object.keys(item.definition)]),
    [["DateStyle", ["postgresql:privileges", "postgresql:value"]]],
  );
  assert.deepEqual(
    environment(`${sql}; ALTER SYSTEM RESET ALL`).parameters!.map((item) => item.name),
    ["datestyle"],
  );
});

test("every object is an environment change, and external names are uses", () => {
  const sql = `DECLARE EXTERNAL ROLE r; DECLARE EXTERNAL DATABASE e;
    GRANT CONNECT ON DATABASE e, postgres TO r`;
  assert.deepEqual(environment(sql).changes, [
    { action: "alter", kind: "database", name: "e" },
    { action: "alter", kind: "database", name: "postgres" },
  ]);
  assert.deepEqual(refused(`${sql}; DROP DATABASE e; DROP ROLE r`)[0]?.[0], "DependentObject");
});

test("a rename and a drop of an object take its list, and a role rename follows", () => {
  const sql = `${created}; GRANT CONNECT ON DATABASE d TO a; GRANT SET ON PARAMETER work_mem TO a;
    ALTER DATABASE d RENAME TO d2; ALTER ROLE a RENAME TO z`;
  assert.ok(listOf(sql, "databases", "d2")!.includes("z=CONNECT/CURRENT_USER"));
  assert.deepEqual(listOf(sql, "parameters", "work_mem"), ["z=SET/CURRENT_USER"]);
  assert.deepEqual(
    refused(`${sql}; DROP DATABASE d2; REVOKE ALL ON PARAMETER work_mem FROM z;
    DROP ROLE z`),
    [],
  );
});

test("DROP ROLE is refused while a known item names the role", () => {
  for (const [grant, target] of [
    ["GRANT CONNECT ON DATABASE d TO a", "database d"],
    ["GRANT CREATE ON TABLESPACE pg_default TO a", "tablespace pg_default"],
    ["GRANT SET ON PARAMETER Work_Mem TO a", "parameter work_mem"],
  ] as const) {
    assert.deepEqual(refused(`${created}; ${grant}; DROP ROLE a`), [
      [
        "DependentObject",
        `DROP ROLE a: role "a" cannot be dropped because some objects depend on it (privileges for ${target})`,
      ],
    ]);
  }
});

test("refusals, in the order of the checks, change nothing", () => {
  const cases = [
    [
      "GRANT USAGE ON DATABASE d TO a",
      "IncompatibleChange",
      "invalid privilege type USAGE for database",
    ],
    [
      "REVOKE USAGE ON TABLESPACE t FROM a",
      "IncompatibleChange",
      "invalid privilege type USAGE for tablespace",
    ],
    [
      "GRANT USAGE ON PARAMETER work_mem TO a",
      "IncompatibleChange",
      "invalid privilege type USAGE for parameter",
    ],
    [
      "GRANT CONNECT ON DATABASE d TO PUBLIC WITH GRANT OPTION",
      "IncompatibleChange",
      "grant options can only be granted to roles",
    ],
    [
      "GRANT USAGE ON DATABASE no TO nobody GRANTED BY a",
      "IncompatibleChange",
      "grantor must be current user",
    ],
    [
      "GRANT USAGE ON DATABASE no TO a GRANTED BY nobody",
      "UndeclaredRole",
      'role "nobody" does not exist',
    ],
    [
      "GRANT USAGE ON DATABASE d, no TO nobody",
      "UndeclaredDatabase",
      'database "no" does not exist',
    ],
    [
      "GRANT CREATE ON TABLESPACE t, no TO a",
      "UndeclaredTablespace",
      'tablespace "no" does not exist',
    ],
    [
      "REVOKE SET ON PARAMETER work_mem, nosuch FROM a",
      "UndeclaredParameter",
      'unrecognized configuration parameter "nosuch"',
    ],
    ["GRANT USAGE ON DATABASE d TO nobody", "UndeclaredRole", 'role "nobody" does not exist'],
  ] as const;
  for (const [statement, code, reason] of cases) {
    const [diagnostic, ...others] = refused(`${created}; ${statement}`);
    assert.equal(diagnostic?.[0], code, statement);
    assert.ok(diagnostic![1]!.endsWith(`: ${reason}`), diagnostic![1]);
    assert.deepEqual(others, [], statement);
  }
  const accepted = `${created}; GRANT CONNECT ON DATABASE d TO a GRANTED BY CURRENT_USER`;
  assert.deepEqual(refused(accepted), []);
});
