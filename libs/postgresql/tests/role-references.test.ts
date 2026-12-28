// ADR 0074 Decision 3.2: every role a statement names resolves (`model/roles.ts`): the words for the
// running role, PUBLIC where PostgreSQL accepts it, `none`, the predefined roles, the external roles.
// The messages are PostgreSQL 18.7's (`get_rolespec_oid`, `gram.y`).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { document } from "@uncutsql/codec";
import type { ExternalUse } from "@uncutsql/core";

import { languageService, schema, toDatabaseSchema } from "../src/index.ts";
import { builtinRoles } from "../src/model/builtin-catalog.ts";
import { trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);
const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));

/** The code and message of each diagnostic of `sql`; none when it replays. */
const refused = (
  sql: string,
  externals?: { readonly roles: readonly { readonly name: string }[] },
) => {
  const result = Effect.runSync(
    Effect.result(
      toDatabaseSchema(parse(sql), "after", externals === undefined ? {} : { externals }),
    ),
  );
  return result._tag === "Success"
    ? []
    : (
        result.failure as { readonly diagnostics: readonly { code: string; message: string }[] }
      ).diagnostics.map((item) => [item.code, item.message]);
};

const table = "CREATE TABLE t (a integer);";
const view = `${table} CREATE VIEW v AS SELECT a FROM t;`;
const wrapper = "CREATE FOREIGN DATA WRAPPER w;";
const spaces = "DECLARE EXTERNAL TABLESPACE x; DECLARE EXTERNAL TABLESPACE y;";
const server = `${wrapper} CREATE SERVER s FOREIGN DATA WRAPPER w;`;

test("the predefined roles are those of PostgreSQL 18.7", () => {
  const roles = builtinRoles();
  assert.equal(roles.length, 16);
  for (const name of ["pg_database_owner", "pg_read_all_data", "pg_monitor", "pg_maintain"]) {
    assert.ok(roles.includes(name), name);
  }
});

test("a declared role resolves, wherever it is declared", () => {
  assert.deepEqual(refused(`DECLARE EXTERNAL ROLE bob; ${table} ALTER TABLE t OWNER TO bob;`), []);
  assert.deepEqual(refused(`${table} ALTER TABLE t OWNER TO bob; DECLARE EXTERNAL ROLE bob;`), []);
  assert.deepEqual(
    refused(`${table} ALTER TABLE t OWNER TO "Bob Smith"; DECLARE EXTERNAL ROLE "Bob Smith";`),
    [],
  );
  assert.deepEqual(
    refused(`${table} ALTER TABLE t OWNER TO seeded;`, { roles: [{ name: "seeded" }] }),
    [],
  );
});

test("a predefined role and the words for the running role resolve", () => {
  for (const role of [
    "pg_database_owner",
    "pg_read_all_data",
    "CURRENT_USER",
    "CURRENT_ROLE",
    "SESSION_USER",
  ]) {
    assert.deepEqual(refused(`${table} ALTER TABLE t OWNER TO ${role};`), [], role);
  }
  assert.deepEqual(refused(`${server} CREATE USER MAPPING FOR USER SERVER s;`), []);
  assert.deepEqual(refused(`${table} CREATE POLICY p ON t TO CURRENT_USER, pg_monitor;`), []);
});

test("PUBLIC is a policy role and a user mapping role, and no owner", () => {
  assert.deepEqual(refused(`${table} CREATE POLICY p ON t TO PUBLIC;`), []);
  assert.deepEqual(refused(`${table} CREATE POLICY p ON t TO "public", CURRENT_USER;`), []);
  assert.deepEqual(refused(`${table} CREATE POLICY p ON t; ALTER POLICY p ON t TO public;`), []);
  assert.deepEqual(refused(`${server} CREATE USER MAPPING FOR PUBLIC SERVER s;`), []);
  assert.deepEqual(refused(`${server} CREATE USER MAPPING FOR "public" SERVER s;`), []);
  assert.deepEqual(refused(`${table} ALTER TABLE t OWNER TO public;`), [
    ["UndeclaredRole", 'ALTER TABLE t OWNER TO: role "public" does not exist'],
  ]);
  assert.deepEqual(refused(`${table} ALTER TABLE t OWNER TO "public";`), [
    ["UndeclaredRole", 'ALTER TABLE t OWNER TO: role "public" does not exist'],
  ]);
  assert.deepEqual(refused("CREATE SCHEMA s AUTHORIZATION public;"), [
    ["UndeclaredRole", 'CREATE SCHEMA s AUTHORIZATION: role "public" does not exist'],
  ]);
});

test("none is reserved, quoted or not", () => {
  const message = 'role name "none" is reserved';
  assert.deepEqual(refused(`${table} ALTER TABLE t OWNER TO "none";`), [
    ["IncompatibleChange", `ALTER TABLE t OWNER TO: ${message}`],
  ]);
  assert.deepEqual(refused(`${table} CREATE POLICY p ON t TO none;`), [
    ["IncompatibleChange", `CREATE POLICY p ON t: ${message}`],
  ]);
  assert.deepEqual(refused(`${server} CREATE USER MAPPING FOR "none" SERVER s;`), [
    ["IncompatibleChange", `CREATE USER MAPPING FOR none SERVER s: ${message}`],
  ]);
});

/** Statements that PostgreSQL refuses only for the role `ghost`, by the site family they exercise. */
const sites: readonly (readonly [string, string, string])[] = [
  ["table", `${table} ALTER TABLE t OWNER TO ghost;`, "ALTER TABLE t OWNER TO"],
  [
    "foreign table",
    `${server} CREATE FOREIGN TABLE f (a integer) SERVER s; ALTER FOREIGN TABLE f OWNER TO ghost;`,
    "ALTER FOREIGN TABLE f OWNER TO",
  ],
  ["view", `${view} ALTER VIEW v OWNER TO ghost;`, "ALTER VIEW v OWNER TO"],
  [
    "materialized view",
    `${table} CREATE MATERIALIZED VIEW m AS SELECT a FROM t; ALTER MATERIALIZED VIEW m OWNER TO ghost;`,
    "ALTER MATERIALIZED VIEW m OWNER TO",
  ],
  ["sequence", "CREATE SEQUENCE s; ALTER SEQUENCE s OWNER TO ghost;", "ALTER SEQUENCE s OWNER TO"],
  ["schema", "CREATE SCHEMA s; ALTER SCHEMA s OWNER TO ghost;", "ALTER SCHEMA s OWNER TO"],
  ["schema authorization", "CREATE SCHEMA s AUTHORIZATION ghost;", "CREATE SCHEMA s AUTHORIZATION"],
  [
    "function",
    "CREATE FUNCTION f() RETURNS integer LANGUAGE sql AS 'SELECT 1'; ALTER FUNCTION f() OWNER TO ghost;",
    "ALTER FUNCTION f OWNER TO",
  ],
  ["type", "CREATE TYPE c AS (a integer); ALTER TYPE c OWNER TO ghost;", "ALTER TYPE c OWNER TO"],
  [
    "domain",
    "CREATE DOMAIN d AS integer; ALTER DOMAIN d OWNER TO ghost;",
    "ALTER DOMAIN d OWNER TO",
  ],
  [
    "collation",
    "CREATE COLLATION c (lc_collate = 'C', lc_ctype = 'C'); ALTER COLLATION c OWNER TO ghost;",
    "ALTER COLLATION c OWNER TO",
  ],
  [
    "publication",
    "CREATE PUBLICATION p; ALTER PUBLICATION p OWNER TO ghost;",
    "ALTER PUBLICATION p OWNER TO",
  ],
  [
    "subscription",
    "CREATE SUBSCRIPTION s CONNECTION 'c' PUBLICATION p WITH (connect = false); ALTER SUBSCRIPTION s OWNER TO ghost;",
    "ALTER SUBSCRIPTION s OWNER TO",
  ],
  [
    "wrapper",
    `${wrapper} ALTER FOREIGN DATA WRAPPER w OWNER TO ghost;`,
    "ALTER FOREIGN DATA WRAPPER w OWNER TO",
  ],
  ["server", `${server} ALTER SERVER s OWNER TO ghost;`, "ALTER SERVER s OWNER TO"],
  [
    "text search dictionary",
    "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = simple); ALTER TEXT SEARCH DICTIONARY d OWNER TO ghost;",
    "ALTER TEXT SEARCH DICTIONARY d OWNER TO",
  ],
  [
    "table tablespace owners",
    `${spaces} ${table} ALTER TABLE ALL IN TABLESPACE x OWNED BY ghost SET TABLESPACE y;`,
    "ALTER TABLE ALL IN TABLESPACE x OWNED BY",
  ],
  [
    "index tablespace owners",
    `${spaces} ${table} ALTER INDEX ALL IN TABLESPACE x OWNED BY CURRENT_USER, ghost SET TABLESPACE y;`,
    "ALTER INDEX ALL IN TABLESPACE x OWNED BY",
  ],
  [
    "materialized view tablespace owners",
    `${spaces} ALTER MATERIALIZED VIEW ALL IN TABLESPACE x OWNED BY ghost SET TABLESPACE y;`,
    "ALTER MATERIALIZED VIEW ALL IN TABLESPACE x OWNED BY",
  ],
  ["policy", `${table} CREATE POLICY p ON t TO CURRENT_USER, ghost;`, "CREATE POLICY p ON t"],
  [
    "altered policy",
    `${table} CREATE POLICY p ON t; ALTER POLICY p ON t TO ghost;`,
    "ALTER POLICY p ON t",
  ],
  [
    "created user mapping",
    `${server} CREATE USER MAPPING FOR ghost SERVER s;`,
    "CREATE USER MAPPING FOR ghost SERVER s",
  ],
  [
    "altered user mapping",
    `${server} CREATE USER MAPPING FOR CURRENT_USER SERVER s; ALTER USER MAPPING FOR ghost SERVER s OPTIONS (ADD a 'b');`,
    "ALTER USER MAPPING FOR ghost SERVER s",
  ],
  [
    "dropped user mapping",
    `${server} DROP USER MAPPING FOR ghost SERVER s;`,
    "DROP USER MAPPING FOR ghost SERVER s",
  ],
];

for (const [family, sql, verb] of sites) {
  test(`an undeclared role is refused: ${family}`, () => {
    assert.deepEqual(refused(sql), [["UndeclaredRole", `${verb}: role "ghost" does not exist`]]);
    // Declared, the role resolves (a mapping that does not exist is another refusal).
    assert.ok(
      !refused(`DECLARE EXTERNAL ROLE ghost; ${sql}`).some(([code]) => code === "UndeclaredRole"),
    );
  });
}

test("DROP USER MAPPING IF EXISTS skips a role that does not exist", () => {
  assert.deepEqual(refused(`${server} DROP USER MAPPING IF EXISTS FOR ghost SERVER s;`), []);
});

test("a statement that is refused for another reason is not checked for its role", () => {
  assert.deepEqual(
    refused("ALTER TABLE nosuch OWNER TO ghost;").map(([code]) => code),
    ["UndeclaredTable"],
  );
});

const usesOf = (
  sql: string,
  externals?: { readonly roles: readonly { readonly name: string }[] },
) => {
  const uses: ExternalUse[] = [];
  Effect.runSync(
    toDatabaseSchema(parse(sql), "after", {
      ...(externals === undefined ? {} : { externals }),
      onExternalUse: (use) => uses.push(use),
    }),
  );
  return uses.map((use) => [use.statement, use.externals]);
};

test("an external role is a use; a predefined role, PUBLIC and the role words are not", () => {
  assert.deepEqual(
    usesOf(`DECLARE EXTERNAL ROLE bob;
${table}
ALTER TABLE t OWNER TO bob;
ALTER TABLE t OWNER TO pg_monitor;
ALTER TABLE t OWNER TO CURRENT_USER;
CREATE POLICY p ON t TO public, bob;`),
    [
      [2, { roles: [{ name: "bob" }] }],
      [5, { roles: [{ name: "bob" }] }],
    ],
  );
  assert.deepEqual(
    usesOf(`${table} ALTER TABLE t OWNER TO seeded;`, { roles: [{ name: "seeded" }] }),
    [[1, { roles: [{ name: "seeded" }] }]],
  );
});

test("the language service does not show a role that another document may declare", () => {
  const shown = (source: string) =>
    languageService.analyze(source).diagnostics.map((item) => item.message);
  assert.deepEqual(shown(`${table} ALTER TABLE t OWNER TO ghost;`), []);
  assert.deepEqual(shown(`${table} CREATE POLICY p ON t TO ghost;`), []);
  assert.deepEqual(
    shown(`DECLARE EXTERNAL ROLE ghost; ${table} ALTER TABLE t OWNER TO ghost;`),
    [],
  );
  // PUBLIC is no owner whatever the other documents declare... but a document may declare nothing named so.
  assert.equal(shown(`${table} ALTER TABLE t OWNER TO "none";`).length, 1);
});
