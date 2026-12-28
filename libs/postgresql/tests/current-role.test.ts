// ADR 0074 Decision 3.2 and planner decisions H1 to H4 and H6 (PGP-07-3): the current role of a
// document and the owner of what it creates.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import { privilegesKey } from "@uncutsql/core";
import type { DatabaseSchema } from "@uncutsql/core";

import { replayAfter } from "../src/database.ts";
import { dialect, fromDatabaseSchema, schema } from "../src/index.ts";
import { commandTag } from "../src/model/command-tags.ts";
import { schemaDependencies } from "../src/schema-dependencies.ts";
import { trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);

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
          "COMMIT AND CHAIN",
          "CREATE TABLE c (x int)",
          "SET ROLE q",
          "SET LOCAL ROLE r",
          "CREATE TABLE d (x int)",
          "COMMIT AND CHAIN",
          "CREATE TABLE e (x int)",
          "COMMIT",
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

/** `target grantee=PRIVILEGE*\/grantor` of every item of every list of the model. */
const items = (database: DatabaseSchema) =>
  (database.privileges ?? [])
    .flatMap(({ items: list, target }) =>
      list.map(
        (item) =>
          `${privilegesKey(target)} ${item.grantee}=${item.privilege}${item.grantable ? "*" : ""}/${item.grantor}`,
      ),
    )
    .toSorted();

/** The items that are not the owner's own. */
const others = (database: DatabaseSchema) =>
  items(database).filter((item) => !item.includes(" CURRENT_USER="));

const holder = [
  roles,
  "CREATE ROLE h",
  "CREATE ROLE m",
  "CREATE TABLE t (a int, b int)",
  "GRANT SELECT ON t TO h WITH GRANT OPTION",
].join("; ");

test("a created role holding a grant option grants and revokes as itself", () => {
  for (const by of ["", " GRANTED BY h", " GRANTED BY CURRENT_USER"]) {
    // What it has no grant option for is left.
    assert.deepEqual(
      others(model(`${holder}; SET ROLE h; GRANT SELECT, INSERT ON t TO r${by}`)),
      ["table public.t h=SELECT*/CURRENT_USER", "table public.t r=SELECT/h"],
      by,
    );
  }
  const columns = `${holder}; SET ROLE h; GRANT SELECT (a) ON t TO r; GRANT ALL ON t TO q`;
  assert.deepEqual(others(model(columns)), [
    "column public.t.a r=SELECT/h",
    "table public.t h=SELECT*/CURRENT_USER",
    "table public.t q=SELECT/h",
  ]);
  assert.deepEqual(others(model(`${columns}; REVOKE SELECT ON t FROM r, q`)), [
    "table public.t h=SELECT*/CURRENT_USER",
  ]);
  assert.deepEqual(
    others(model(`${holder}; SET ROLE h; GRANT SELECT ON ALL TABLES IN SCHEMA public TO r`)),
    ["table public.t h=SELECT*/CURRENT_USER", "table public.t r=SELECT/h"],
  );
  const parameter = model(
    `${roles}; CREATE ROLE h; GRANT SET ON PARAMETER work_mem TO h WITH GRANT OPTION;
     SET ROLE h; GRANT SET ON PARAMETER work_mem TO r`,
  ).environment!.parameters![0]!.definition as Record<string, unknown>;
  assert.deepEqual(
    (parameter["postgresql:privileges"] as { grantee: string; grantor: string }[]).map(
      (item) => `${item.grantee}/${item.grantor}`,
    ),
    ["h/CURRENT_USER", "r/h"],
  );
});

test("any other current role grants as the owner", () => {
  const cases = [
    // External: its attributes are not known.
    [
      `${roles}; CREATE TABLE t (a int); GRANT SELECT ON t TO r WITH GRANT OPTION; SET ROLE r`,
      "CURRENT_USER",
    ],
    [`${holder}; ALTER ROLE h SUPERUSER; SET ROLE h`, "CURRENT_USER"],
    // No grant option.
    [`${holder}; SET ROLE m`, "CURRENT_USER"],
    // A member of the owner.
    [`${holder}; ALTER TABLE t OWNER TO m; GRANT m TO h; SET ROLE h`, "m"],
  ] as const;
  for (const [setup, owner] of cases) {
    const found = items(model(`${setup}; GRANT SELECT ON t TO q`)).filter((item) =>
      item.includes(" q="),
    );
    assert.deepEqual(found, [`table public.t q=SELECT/${owner}`], setup);
  }
});

test("dependent grants of a switched role need CASCADE", () => {
  const dependent = `${holder}; SET ROLE h; GRANT SELECT ON t TO r; RESET ROLE`;
  assert.deepEqual(refused(`${dependent}; REVOKE SELECT ON t FROM h`), [
    ["DependentObject", "REVOKE ON TABLE t: dependent privileges exist"],
  ]);
  assert.deepEqual(items(model(`${dependent}; REVOKE SELECT ON t FROM h CASCADE`)), []);
  // A list with such a grantor cannot be written.
  const written = Effect.runSync(Effect.result(fromDatabaseSchema(model(dependent))));
  assert.ok(Result.isFailure(written));
  assert.match(written.failure.message, /have a grantor other than its owner/);
});

test("GRANTED BY names the current role only, and grant options are not granted back", () => {
  for (const [setup, grantedBy] of [
    ["SET ROLE h", "m"],
    ["SET ROLE h", "SESSION_USER"],
    ["SET SESSION AUTHORIZATION m; SET ROLE h", "SESSION_USER"],
  ] as const) {
    assert.deepEqual(
      refused(`${holder}; ${setup}; GRANT SELECT ON t TO r GRANTED BY ${grantedBy}`),
      [["IncompatibleChange", "GRANT ON TABLE t: grantor must be current user"]],
      `${setup}; ${grantedBy}`,
    );
  }
  assert.deepEqual(
    refused(
      `${holder}; SET ROLE h; GRANT SELECT ON t TO m WITH GRANT OPTION; SET ROLE m;
       GRANT SELECT ON t TO h WITH GRANT OPTION`,
    ),
    [
      [
        "IncompatibleChange",
        "GRANT ON TABLE t: grant options cannot be granted back to your own grantor",
      ],
    ],
  );
});

/** `role<member by grantor` and the options that are on, of the memberships of created roles. */
const memberships = (database: DatabaseSchema) => [
  ...new Set(
    (database.environment?.roles ?? []).flatMap(({ definition }) =>
      (
        ((definition as Record<string, unknown>)["postgresql:memberships"] ?? []) as {
          admin: boolean;
          grantor: string;
          inherit?: boolean;
          member: string;
          role: string;
          set: boolean;
        }[]
      ).map((item) =>
        [
          `${item.role}<${item.member} by ${item.grantor}`,
          ...(["admin", "inherit", "set"] as const).filter((key) => item[key] === true),
        ].join(" "),
      ),
    ),
  ),
];

const creator = [
  "CREATE ROLE g",
  "CREATE ROLE h CREATEROLE",
  "CREATE ROLE m",
  "GRANT g TO h WITH ADMIN OPTION",
].join("; ");

test("the grantor of a membership is the current role, or the one whose admin option it has", () => {
  const before = ["g<h by CURRENT_USER admin inherit set"];
  for (const statement of ["GRANT g TO m", "ALTER GROUP g ADD USER m"]) {
    assert.deepEqual(
      memberships(model(`${creator}; SET ROLE h; ${statement}`)),
      [...before, "g<m by h inherit set"],
      statement,
    );
  }
  assert.deepEqual(
    memberships(model(`${creator}; SET ROLE h; GRANT g TO m; REVOKE g FROM m`)),
    before,
  );
  assert.deepEqual(
    memberships(model(`${creator}; CREATE ROLE i; GRANT h TO i; SET ROLE i; GRANT g TO m`)),
    [...before, "g<m by h inherit set", "h<i by CURRENT_USER inherit set"].toSorted(),
  );
  assert.ok(
    memberships(model(`${creator}; CREATE ROLE s SUPERUSER; SET ROLE s; GRANT g TO m`)).includes(
      "g<m by CURRENT_USER inherit set",
    ),
  );
});

test("a role a created role creates has it as admin member", () => {
  const created = `${creator}; SET ROLE h; CREATE ROLE n IN ROLE g ADMIN m`;
  assert.deepEqual(memberships(model(created)).toSorted(), [
    "g<h by CURRENT_USER admin inherit set",
    "g<n by h inherit set",
    "n<h by CURRENT_USER admin",
    "n<m by h admin inherit set",
  ]);
  assert.deepEqual(refused(`${creator}; SET ROLE h; CREATE ROLE n IN ROLE h`), [
    ["IncompatibleChange", 'CREATE ROLE n: role "n" is a member of role "h"'],
  ]);
  // It goes with the role, and no other current role gets one.
  assert.deepEqual(memberships(model(`${created}; RESET ROLE; DROP ROLE n`)), [
    "g<h by CURRENT_USER admin inherit set",
  ]);
  const superuser = `${creator}; CREATE ROLE p SUPERUSER; SET ROLE p; CREATE ROLE n`;
  assert.deepEqual(memberships(model(superuser)), ["g<h by CURRENT_USER admin inherit set"]);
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

test("OWNER TO the migration role records no owner for domains and operator classes and families", () => {
  const setup =
    "CREATE SCHEMA app; DECLARE EXTERNAL ROLE r; CREATE DOMAIN app.d AS integer; " +
    "CREATE OPERATOR CLASS app.c FOR TYPE integer USING btree AS OPERATOR 1 =, " +
    "FUNCTION 1 btint4cmp(integer, integer)";
  const plain = model(setup);
  for (const word of ["CURRENT_USER", "CURRENT_ROLE", "SESSION_USER"]) {
    const statements = [
      "DOMAIN app.d",
      "OPERATOR CLASS app.c USING btree",
      "OPERATOR FAMILY app.c USING btree",
    ].map((target) => `ALTER ${target} OWNER TO r; ALTER ${target} OWNER TO ${word}`);
    assert.deepEqual(model(setup, statements.join("; ")), plain, word);
  }
});

test("REASSIGN OWNED to the migration role leaves a table and a schema as created", () => {
  const setup = "CREATE ROLE a; CREATE SCHEMA app; CREATE TABLE app.t (i integer)";
  const owned = "ALTER SCHEMA app OWNER TO a; ALTER TABLE app.t OWNER TO a";
  const after = model(setup, `${owned}; REASSIGN OWNED BY a TO CURRENT_USER`);
  assert.deepEqual(
    [after.namespaces, after.tables],
    [model(setup).namespaces, model(setup).tables],
  );
  Effect.runSync(fromDatabaseSchema(after));
});

// PGP-07-8 (planner decision H3): an object that completes a shell keeps the shell's key, so the
// current role is recorded where it is completed.
const operatorOwners = (database: DatabaseSchema) =>
  Object.fromEntries(
    (database.operators ?? []).map((item) => [
      item.identity.name,
      item.definition[ownerKey] ?? item.definition["owner"],
    ]),
  );

const pairs = [
  "CREATE OPERATOR <<< (leftarg = int4, rightarg = int4, function = int4lt, commutator = >>>)",
  "CREATE OPERATOR >>> (leftarg = int4, rightarg = int4, function = int4gt, commutator = <<<)",
];

const baseType = [
  "CREATE TYPE b",
  "CREATE FUNCTION b_in(cstring) RETURNS b LANGUAGE internal IMMUTABLE STRICT AS 'int4in'",
  "CREATE FUNCTION b_out(b) RETURNS cstring LANGUAGE internal IMMUTABLE STRICT AS 'int4out'",
  "CREATE TYPE b (INPUT = b_in, OUTPUT = b_out, INTERNALLENGTH = 4, PASSEDBYVALUE, ALIGNMENT = int4)",
];

test("a base, range or composite type that completes a shell records the current role", () => {
  const database = model(
    [
      "CREATE ROLE r SUPERUSER",
      "SET ROLE r",
      ...baseType,
      "CREATE TYPE rg; CREATE TYPE rg AS RANGE (subtype = integer)",
      "CREATE TYPE c; CREATE TYPE c AS (x integer)",
    ].join(";\n"),
  );
  assert.deepEqual(owners(database), { b: "r", b_in: "r", b_out: "r", c: "r", rg: "r" });
});

test("both operators of a commutator pair record the current role", () => {
  const database = model(["CREATE ROLE r SUPERUSER", "SET ROLE r", ...pairs].join(";\n"));
  assert.deepEqual(operatorOwners(database), { "<<<": "r", ">>>": "r" });
});

test("a shell the migration role made and nobody completed records no owner", () => {
  const database = model(
    "CREATE ROLE r SUPERUSER; CREATE TYPE sh; SET ROLE r; CREATE TABLE x (a int)",
  );
  assert.equal(owners(database)["sh"], undefined);
});

test("a completed base type and its operators follow the role through the statements", () => {
  const setup = `${roles}; ALTER DEFAULT PRIVILEGES FOR ROLE r GRANT USAGE ON TYPES TO q; SET ROLE r`;
  const database = model([setup, ...baseType, ...pairs].join(";\n"));
  assert.equal(owners(database)["b"], "r");
  assert.deepEqual(operatorOwners(database), { "<<<": "r", ">>>": "r" });
  // The default privilege of `r` for `q` is on the completed base type.
  const usage = (value: DatabaseSchema) =>
    (value.privileges ?? []).flatMap(({ items }) =>
      items.filter((item) => item.privilege === "USAGE").map((item) => item.grantee),
    );
  assert.ok(usage(database).includes("q"));
  // REASSIGN OWNED after the switch gives the completed type and the pair to the new owner.
  const moved = model(
    [setup, ...baseType, ...pairs, "RESET ROLE", "REASSIGN OWNED BY r TO q"].join(";\n"),
  );
  assert.equal(owners(moved)["b"], "q");
  assert.deepEqual(operatorOwners(moved), { "<<<": "q", ">>>": "q" });
});

test("fromDatabaseSchema writes OWNER TO the switched role for a completed base type and its operators", () => {
  // The functions are declared externally: a managed base type's functions are written after it.
  const database = model(
    [
      roles,
      "SET ROLE r",
      "CREATE TYPE b",
      "DECLARE EXTERNAL FUNCTION ext.b_in(cstring) RETURNS b",
      "DECLARE EXTERNAL FUNCTION ext.b_out(b) RETURNS cstring",
      "CREATE TYPE b (INPUT = ext.b_in, OUTPUT = ext.b_out, INTERNALLENGTH = 4, PASSEDBYVALUE, ALIGNMENT = int4)",
      ...pairs,
    ].join(";\n"),
  );
  const written = Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(JSON.parse(JSON.stringify(database))), schemaDocument.encode),
  );
  assert.match(written, /ALTER TYPE public\.b OWNER TO r/);
  assert.match(written, /ALTER OPERATOR public\.<<<\(INTEGER, INTEGER\) OWNER TO r/);
  assert.match(written, /ALTER OPERATOR public\.>>>\(INTEGER, INTEGER\) OWNER TO r/);
});

test("DROP ROLE is refused while the role owns only a completed base type or operator", () => {
  const typeOnly = ["CREATE ROLE r SUPERUSER", "SET ROLE r", ...baseType, "RESET ROLE"].join(";\n");
  assert.equal(refused(`${typeOnly}; DROP ROLE r`)[0]![0], "DependentObject");
  const operatorsOnly = ["CREATE ROLE r SUPERUSER", "SET ROLE r", ...pairs, "RESET ROLE"].join(
    ";\n",
  );
  assert.equal(refused(`${operatorsOnly}; DROP ROLE r`)[0]![0], "DependentObject");
});
