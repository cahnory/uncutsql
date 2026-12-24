// ADR 0074 Decision 5 (PGP-05-5): replay of GRANT and REVOKE on the objects of the database, the
// lists in `privileges` and the statements written back from them.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { privilegesKey } from "@uncutsql/core";
import type { DatabaseSchema } from "@uncutsql/core";

import { dialect, fromDatabaseSchema, schemaParts } from "../src/index.ts";
import { extensionCatalog } from "../src/model/extensions/catalog.ts";
import { fixedExtensionSchema } from "../src/model/extensions/declarations.ts";
import { script, upMigration } from "./workflow.ts";

const replay = (sql: string) =>
  Effect.runSync(
    Effect.result(
      Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast, "after")),
    ),
  );

const model = (...statements: readonly string[]): DatabaseSchema => {
  const result = replay(statements.join(";\n"));
  if (Result.isFailure(result)) {
    assert.fail(JSON.stringify(result.failure, null, 2));
  }
  return result.success;
};

/** The lists of a model: by object, each item `grantee=PRIVILEGE`, `*` with a grant option. */
const listsOf = (database: DatabaseSchema) =>
  Object.fromEntries(
    (database.privileges ?? []).map(({ items, target }) => [
      privilegesKey(target),
      items
        .map((item) => `${item.grantee}=${item.privilege}${item.grantable ? "*" : ""}`)
        .toSorted(),
    ]),
  );

const lists = (...statements: readonly string[]) => listsOf(model(...statements));

const written = (database: DatabaseSchema) =>
  Effect.runSync(Effect.flatMap(fromDatabaseSchema(database), dialect.format));

const refused = (...statements: readonly string[]) => {
  const result = replay(statements.join(";\n"));
  return Result.isSuccess(result)
    ? []
    : (
        result.failure as unknown as { diagnostics: { code: string; message: string }[] }
      ).diagnostics.map(({ code, message }) => [code, message]);
};

const roles = "DECLARE EXTERNAL ROLE r; DECLARE EXTERNAL ROLE q";

const objects = [
  roles,
  "CREATE SCHEMA app",
  "CREATE TABLE t (a int, b int)",
  "CREATE INDEX t_b ON t (b)",
  "CREATE VIEW v AS SELECT a FROM t",
  "CREATE SEQUENCE s",
  "CREATE TABLE i (a int GENERATED ALWAYS AS IDENTITY, b int)",
  "CREATE TYPE e AS ENUM ('a')",
  "CREATE DOMAIN d AS int",
  "CREATE TYPE c AS (x int)",
  "CREATE TYPE rg AS RANGE (subtype = int4)",
  "CREATE FUNCTION f(int) RETURNS int LANGUAGE sql AS 'select 1'",
  "CREATE PROCEDURE pr() LANGUAGE sql AS 'select 1'",
  "CREATE FOREIGN DATA WRAPPER w",
  "CREATE SERVER sv FOREIGN DATA WRAPPER w",
  "CREATE EXTENSION citext",
  "CREATE EXTENSION pg_stat_statements",
  "CREATE EXTENSION postgres_fdw",
] as const;

const grants = [
  "GRANT SELECT, UPDATE (a) ON t TO r, PUBLIC",
  "GRANT ALL (a) ON v TO r",
  "GRANT SELECT (last_value) ON s TO r",
  "GRANT USAGE ON s TO r",
  "GRANT SELECT ON i_a_seq TO r",
  "GRANT USAGE ON TYPE t, v, e, c, rg, int4, citext TO r",
  "REVOKE USAGE ON DOMAIN d FROM PUBLIC",
  "GRANT EXECUTE ON FUNCTION f(int), abs(int), citext_eq(citext, citext) TO r",
  "GRANT EXECUTE ON PROCEDURE pr TO r",
  "GRANT EXECUTE ON ROUTINE pg_stat_statements_reset, pg_config TO r",
  "GRANT SELECT ON pg_stat_statements TO r",
  "GRANT USAGE ON LANGUAGE sql, plpgsql TO r",
  "GRANT USAGE ON SCHEMA public, app TO r",
  "GRANT USAGE ON FOREIGN DATA WRAPPER w, postgres_fdw TO r",
  "GRANT USAGE ON FOREIGN SERVER sv TO r WITH GRANT OPTION",
] as const;

test("every kind of object holds its list, and the written statements give the same model", () => {
  const database = model(...objects, ...grants);
  const found = listsOf(database);
  assert.deepEqual(Object.keys(found).length, database.privileges!.length);
  assert.deepEqual(found["table public.t"], [
    "CURRENT_USER=DELETE",
    "CURRENT_USER=INSERT",
    "CURRENT_USER=MAINTAIN",
    "CURRENT_USER=REFERENCES",
    "CURRENT_USER=SELECT",
    "CURRENT_USER=TRIGGER",
    "CURRENT_USER=TRUNCATE",
    "CURRENT_USER=UPDATE",
    "public=SELECT",
    "r=SELECT",
  ]);
  assert.deepEqual(found["column public.t.a"], ["public=UPDATE", "r=UPDATE"]);
  assert.deepEqual(found["server sv"], ["CURRENT_USER=USAGE", "r=USAGE*"]);
  assert.deepEqual(found["schema public"], [
    "pg_database_owner=CREATE",
    "pg_database_owner=USAGE",
    "public=USAGE",
    "r=USAGE",
  ]);
  assert.deepEqual(listsOf(model(written(database))), found);
  assert.deepEqual(model(written(database)).privileges, database.privileges);
});

test("revoking everything keeps an empty list, which is written back", () => {
  const database = model(
    roles,
    "CREATE TABLE t (a int)",
    "CREATE FUNCTION f() RETURNS int LANGUAGE sql AS 'select 1'",
    "REVOKE ALL ON t FROM CURRENT_USER",
    "REVOKE ALL ON FUNCTION f FROM PUBLIC, CURRENT_USER",
  );
  assert.deepEqual(
    database.privileges!.map((item) => item.items),
    [[], []],
  );
  assert.deepEqual(model(written(database)).privileges, database.privileges);
});

test("a list equal to the default is no entry", () => {
  const database = model(
    ...objects,
    ...grants,
    ...grants.flatMap((grant) =>
      grant.startsWith("GRANT")
        ? [
            grant
              .replace("GRANT", "REVOKE")
              .replace(" TO ", " FROM ")
              .replace(" WITH GRANT OPTION", ""),
          ]
        : [],
    ),
    "GRANT USAGE ON DOMAIN d TO PUBLIC",
    "REVOKE SELECT ON t FROM PUBLIC",
  );
  assert.equal("privileges" in database, false);
});

test("a grant option is revoked alone, and a revoke on a relation reaches its columns", () => {
  const found = lists(
    roles,
    "CREATE TABLE t (a int, b int)",
    "GRANT SELECT ON t TO r WITH GRANT OPTION",
    "REVOKE GRANT OPTION FOR SELECT ON t FROM r",
    "GRANT SELECT (a), INSERT (a) ON t TO r",
    "GRANT SELECT (b) ON t TO r",
    "REVOKE SELECT ON t FROM r",
  );
  assert.deepEqual(found["column public.t.a"], ["r=INSERT"]);
  assert.equal(found["column public.t.b"], undefined);
  assert.equal(found["table public.t"], undefined);
});

test("a sequence takes the privileges it has from ON TABLE, and columns only SELECT", () => {
  const found = lists(
    roles,
    "CREATE SEQUENCE s",
    "GRANT DELETE, SELECT ON s TO r",
    "GRANT DELETE ON TABLE s TO q",
    "GRANT ALL (last_value) ON s TO q",
  );
  assert.ok(found["sequence public.s"]!.includes("r=SELECT"));
  assert.ok(!found["sequence public.s"]!.some((item) => item.startsWith("q=")));
  assert.deepEqual(found["column public.s.last_value"], ["q=SELECT"]);
});

test("a refused statement changes nothing and answers as PostgreSQL does", () => {
  const setup = [...objects, "CREATE TABLE ix (a int)"];
  const cases: readonly (readonly [string, string, string])[] = [
    ["GRANT SELECT ON t TO r GRANTED BY q", "IncompatibleChange", "grantor must be current user"],
    ["GRANT SELECT ON t, nosuch TO nobody", "UndeclaredTable", 'relation "nosuch" does not exist'],
    [
      "GRANT SELECT ON SEQUENCE nosuch TO r",
      "UndeclaredSequence",
      'relation "nosuch" does not exist',
    ],
    ["GRANT SELECT ON t TO nobody", "UndeclaredRole", 'role "nobody" does not exist'],
    ["GRANT SELECT ON SEQUENCE t TO r", "WrongObjectKind", '"t" is not a sequence'],
    [
      "GRANT DELETE ON SEQUENCE s TO r",
      "IncompatibleChange",
      "invalid privilege type DELETE for sequence",
    ],
    ["GRANT USAGE ON t TO r", "IncompatibleChange", "invalid privilege type USAGE for table"],
    [
      "GRANT EXECUTE ON s TO r",
      "IncompatibleChange",
      "invalid privilege type EXECUTE for relation",
    ],
    ["GRANT USAGE (a) ON t TO r", "IncompatibleChange", "invalid privilege type USAGE for column"],
    [
      "GRANT SELECT (a) ON SEQUENCE s TO r",
      "IncompatibleChange",
      "column privileges are only valid for relations",
    ],
    [
      "GRANT USAGE (a) ON TYPE e TO r",
      "IncompatibleChange",
      "column privileges are only valid for relations",
    ],
    [
      "GRANT SELECT (nosuch) ON t TO r",
      "UndeclaredColumn",
      'column "nosuch" of relation "t" does not exist',
    ],
    [
      "GRANT SELECT (a) ON t TO PUBLIC WITH GRANT OPTION",
      "IncompatibleChange",
      "grant options can only be granted to roles",
    ],
    ["GRANT SELECT ON t_b TO r", "WrongObjectKind", '"t_b" is an index'],
    ["GRANT SELECT ON c TO r", "WrongObjectKind", '"c" is a composite type'],
    ["GRANT USAGE ON DOMAIN e TO r", "WrongObjectKind", '"e" is not a domain'],
    ["GRANT USAGE ON DOMAIN int4 TO r", "WrongObjectKind", '"int4" is not a domain'],
    ["GRANT USAGE ON TYPE _e TO r", "IncompatibleChange", "cannot set privileges of array types"],
    [
      "GRANT USAGE ON TYPE _int4 TO r",
      "IncompatibleChange",
      "cannot set privileges of array types",
    ],
    [
      "GRANT USAGE ON TYPE int4multirange TO r",
      "IncompatibleChange",
      "cannot set privileges of multirange types",
    ],
    [
      "GRANT USAGE ON TYPE rg_multirange TO r",
      "IncompatibleChange",
      "cannot set privileges of multirange types",
    ],
    ["GRANT USAGE ON TYPE nosuch TO r", "UndeclaredType", 'type "nosuch" does not exist'],
    [
      "GRANT EXECUTE ON FUNCTION f(text) TO r",
      "UndeclaredFunction",
      "function f(text) does not exist",
    ],
    [
      "GRANT EXECUTE ON FUNCTION abs TO r",
      "AmbiguousFunctionCall",
      'function name "abs" is not unique',
    ],
    ["GRANT EXECUTE ON PROCEDURE f(int) TO r", "WrongObjectKind", "f(integer) is not a procedure"],
    ["GRANT EXECUTE ON FUNCTION pr() TO r", "WrongObjectKind", "pr() is not a function"],
    [
      "GRANT EXECUTE ON PROCEDURE abs(int) TO r",
      "WrongObjectKind",
      "abs(integer) is not a procedure",
    ],
    [
      "GRANT USAGE ON LANGUAGE nosuch TO r",
      "UndeclaredLanguage",
      'language "nosuch" does not exist',
    ],
    [
      "GRANT USAGE ON LANGUAGE internal TO r",
      "IncompatibleChange",
      'language "internal" is not trusted',
    ],
    ["GRANT USAGE ON SCHEMA nosuch TO r", "UndeclaredNamespace", 'schema "nosuch" does not exist'],
    [
      "GRANT USAGE ON FOREIGN SERVER nosuch TO r",
      "UndeclaredServer",
      'server "nosuch" does not exist',
    ],
    [
      "GRANT USAGE ON FOREIGN DATA WRAPPER nosuch TO r",
      "UndeclaredForeignDataWrapper",
      'foreign-data wrapper "nosuch" does not exist',
    ],
  ];
  for (const [sql, code, message] of cases) {
    const [first, ...others] = refused(...setup, sql);
    assert.equal(others.length, 0, sql);
    assert.equal(first?.[0], code, `${sql}: ${first?.[1]}`);
    assert.ok(first![1]!.endsWith(`: ${message}`), `${sql}: ${first![1]}`);
  }
});

test("external and unmanaged objects are refused with ExternalObjectPrivilege", () => {
  const external = [
    roles,
    "DECLARE EXTERNAL TABLE x (a int)",
    "DECLARE EXTERNAL EXTENSION citext SCHEMA public",
    "DECLARE EXTERNAL FUNCTION g() RETURNS int",
  ];
  for (const sql of [
    "GRANT SELECT ON x TO r",
    "GRANT USAGE ON TYPE citext TO r",
    "GRANT EXECUTE ON FUNCTION g() TO r",
    "GRANT EXECUTE ON FUNCTION citext_eq(citext, citext) TO r",
    "GRANT SELECT ON pg_catalog.pg_class TO r",
    "GRANT SELECT ON other.t TO r",
    "GRANT USAGE ON SCHEMA pg_catalog TO r",
  ]) {
    const [first] = refused(...external, sql);
    assert.equal(first?.[0], "ExternalObjectPrivilege", `${sql}: ${first?.[1]}`);
    assert.match(first![1]!, /the tool that owns it grants its privileges/);
  }
});

const granted = [
  roles,
  "CREATE SCHEMA app",
  "CREATE TABLE t (a int, b int)",
  "GRANT SELECT ON t TO r",
  "GRANT SELECT (a) ON t TO q",
  "GRANT USAGE ON TYPE t TO r",
] as const;

const held = (name: string, column: string) => [
  `column ${name}.${column}`,
  `table ${name}`,
  `type ${name}`,
];

const keys = (...statements: readonly string[]) => Object.keys(lists(...statements)).toSorted();

test("a list follows renames and moves of its relation and column", () => {
  assert.deepEqual(keys(...granted, "ALTER TABLE t RENAME TO u"), held("public.u", "a"));
  assert.deepEqual(keys(...granted, "ALTER TABLE t RENAME COLUMN a TO z"), held("public.t", "z"));
  assert.deepEqual(keys(...granted, "ALTER TABLE t ALTER a TYPE bigint"), held("public.t", "a"));
  assert.deepEqual(keys(...granted, "ALTER TABLE t SET SCHEMA app"), held("app.t", "a"));
  assert.deepEqual(
    keys(...granted, "ALTER TABLE t SET SCHEMA app", "ALTER SCHEMA app RENAME TO other"),
    held("other.t", "a"),
  );
  const view = [
    roles,
    "CREATE SCHEMA app",
    "CREATE TABLE t (a int)",
    "CREATE VIEW v AS SELECT a FROM t",
    "GRANT SELECT ON v TO r",
    "GRANT SELECT (a) ON v TO q",
    "GRANT USAGE ON TYPE v TO r",
  ];
  const kept = (name: string) =>
    [`type ${name}`, `view ${name}`, `view column ${name}.a`].toSorted();
  assert.deepEqual(keys(...view, "ALTER VIEW v RENAME TO u"), kept("public.u"));
  assert.deepEqual(keys(...view, "ALTER VIEW v SET SCHEMA app"), kept("app.v"));
  assert.deepEqual(
    keys(...view, "CREATE OR REPLACE VIEW v AS SELECT a FROM t WHERE a > 0"),
    kept("public.v"),
  );
});

test("a list follows its sequence, identity sequence, routine, type and foreign data", () => {
  const sql = [
    roles,
    "CREATE SCHEMA app",
    "CREATE SEQUENCE s",
    "GRANT USAGE ON s TO r",
    "GRANT SELECT (last_value) ON s TO r",
    "CREATE TABLE i (a int GENERATED ALWAYS AS IDENTITY)",
    "GRANT SELECT ON i_a_seq TO r",
    "CREATE FUNCTION f() RETURNS int LANGUAGE sql AS 'select 1'",
    "GRANT EXECUTE ON FUNCTION f TO r",
    "CREATE TYPE e AS ENUM ('a')",
    "GRANT USAGE ON TYPE e TO r",
    "CREATE FOREIGN DATA WRAPPER w",
    "CREATE SERVER sv FOREIGN DATA WRAPPER w",
    "GRANT USAGE ON FOREIGN DATA WRAPPER w TO r",
    "GRANT USAGE ON FOREIGN SERVER sv TO r",
  ];
  assert.deepEqual(
    keys(
      ...sql,
      "ALTER SEQUENCE s RENAME TO s2",
      "ALTER SEQUENCE s2 SET SCHEMA app",
      "ALTER TABLE i RENAME TO j",
      "ALTER TABLE j RENAME COLUMN a TO z",
      "ALTER SEQUENCE i_a_seq RENAME TO n",
      "ALTER FUNCTION f() RENAME TO g",
      "ALTER FUNCTION g() SET SCHEMA app",
      "ALTER TYPE e RENAME TO e2",
      "ALTER TYPE e2 SET SCHEMA app",
      "ALTER FOREIGN DATA WRAPPER w RENAME TO w2",
      "ALTER SERVER sv RENAME TO sv2",
    ),
    [
      "column app.s2.last_value",
      "enum app.e2",
      "foreign-data wrapper w2",
      "function app.g()",
      "sequence app.s2",
      "sequence public.n",
      "server sv2",
    ],
  );
  assert.deepEqual(
    keys(...sql, "CREATE OR REPLACE FUNCTION f() RETURNS int LANGUAGE sql AS 'select 2'"),
    keys(...sql),
  );
  assert.deepEqual(
    keys(...sql, "ALTER TABLE i SET SCHEMA app").includes("sequence app.i_a_seq"),
    true,
  );
});

test("a list goes with its object, by CASCADE, DROP SCHEMA and DROP EXTENSION too", () => {
  const sql = [
    roles,
    "CREATE SCHEMA app",
    "CREATE TABLE app.t (a int, b int)",
    "CREATE VIEW app.v AS SELECT a FROM app.t",
    "CREATE SEQUENCE app.s",
    "CREATE TABLE app.i (a int GENERATED ALWAYS AS IDENTITY)",
    "CREATE FUNCTION app.f() RETURNS int LANGUAGE sql AS 'select 1'",
    "CREATE DOMAIN app.d AS int",
    "GRANT SELECT ON app.t, app.v, app.i_a_seq TO r",
    "GRANT SELECT (a) ON app.t TO q",
    "GRANT SELECT (last_value) ON app.s TO r",
    "GRANT USAGE ON app.s TO r",
    "GRANT USAGE ON TYPE app.t, app.v, app.d TO r",
    "GRANT EXECUTE ON FUNCTION app.f TO r",
    "GRANT USAGE ON SCHEMA app TO r",
    "CREATE FOREIGN DATA WRAPPER w",
    "CREATE SERVER sv FOREIGN DATA WRAPPER w",
    "GRANT USAGE ON FOREIGN DATA WRAPPER w TO r",
    "GRANT USAGE ON FOREIGN SERVER sv TO r",
    "CREATE EXTENSION citext",
    "GRANT USAGE ON TYPE citext TO r",
    "GRANT EXECUTE ON FUNCTION citext_eq(citext, citext) TO r",
  ];
  assert.deepEqual(
    keys(
      ...sql,
      "DROP SCHEMA app CASCADE",
      "DROP FOREIGN DATA WRAPPER w CASCADE",
      "DROP EXTENSION citext",
    ),
    [],
  );
  const after = keys(
    ...sql,
    "DROP TABLE app.t CASCADE",
    "ALTER TABLE app.i ALTER a DROP IDENTITY",
    "DROP SEQUENCE app.s",
    "DROP FUNCTION app.f",
    "DROP DOMAIN app.d",
    "DROP SERVER sv",
    "CREATE SERVER sv FOREIGN DATA WRAPPER w",
    "CREATE TABLE app.t (a int)",
  );
  assert.deepEqual(after, [
    "foreign-data wrapper w",
    'function public.citext_eq({"name":"citext","schema":"public"}, {"name":"citext","schema":"public"})',
    "schema app",
    "type public.citext",
  ]);
  assert.deepEqual(keys(...granted, "ALTER TABLE t DROP COLUMN a", "ALTER TABLE t ADD a int"), [
    "table public.t",
    "type public.t",
  ]);
});

test("an extension's lists follow ALTER EXTENSION SET SCHEMA", () => {
  const found = keys(
    roles,
    "CREATE SCHEMA app",
    "CREATE EXTENSION pg_stat_statements",
    "GRANT SELECT ON pg_stat_statements TO r",
    "GRANT SELECT (query) ON pg_stat_statements TO r",
    "GRANT EXECUTE ON FUNCTION pg_stat_statements_reset TO r",
    "ALTER EXTENSION pg_stat_statements SET SCHEMA app",
  );
  assert.equal(found.length, 3);
  assert.ok(
    found.every((key) => key.includes("app.pg_stat_statements")),
    found.join(", "),
  );
});

test("a model with lists is written in parts", () => {
  const database = model(...objects, ...grants);
  const parts = Effect.runSync(schemaParts(database));
  assert.deepEqual(model(parts.map((part) => part.sql).join("\n")).privileges, database.privileges);
});

test("ALL … IN SCHEMA covers what the schema holds at the statement", () => {
  const setup = [
    roles,
    "CREATE SCHEMA app",
    "CREATE TABLE app.t (a int GENERATED ALWAYS AS IDENTITY)",
    "CREATE VIEW app.v AS SELECT 1 AS a",
    "CREATE SEQUENCE app.s",
    "CREATE FUNCTION app.f(int) RETURNS int LANGUAGE sql AS 'select 1'",
    "CREATE PROCEDURE app.pr() LANGUAGE sql AS 'select 1'",
  ];
  assert.deepEqual(
    keys(...setup, "GRANT SELECT ON ALL TABLES IN SCHEMA app TO r", "CREATE TABLE app.u (a int)"),
    ["table app.t", "view app.v"],
  );
  assert.deepEqual(keys(...setup, "GRANT USAGE ON ALL SEQUENCES IN SCHEMA app TO r"), [
    "sequence app.s",
    "sequence app.t_a_seq",
  ]);
  const f = 'function app.f({"name":"integer"})';
  const pr = "function app.pr()";
  for (const [word, expected] of [
    ["FUNCTIONS", [f]],
    ["PROCEDURES", [pr]],
    ["ROUTINES", [f, pr]],
  ] as const) {
    assert.deepEqual(
      keys(...setup, `GRANT EXECUTE ON ALL ${word} IN SCHEMA app TO r`),
      expected,
      word,
    );
  }
  assert.deepEqual(
    keys(roles, "CREATE SCHEMA app", "GRANT SELECT ON ALL TABLES IN SCHEMA app TO r"),
    [],
  );
});

test("ALL … IN SCHEMA refuses a schema outside the managed scope", () => {
  for (const [sql, code] of [
    ["GRANT SELECT ON ALL TABLES IN SCHEMA nosuch TO r", "UndeclaredNamespace"],
    ["GRANT SELECT ON ALL TABLES IN SCHEMA pg_catalog TO r", "ExternalObjectPrivilege"],
    ["GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA information_schema TO r", "ExternalObjectPrivilege"],
    ["GRANT USAGE ON ALL TABLES IN SCHEMA public TO nobody", "UndeclaredRole"],
  ] as const) {
    assert.equal(refused(roles, sql)[0]?.[0], code, sql);
  }
});

test("the GRANT elements of CREATE SCHEMA run last and read public after the new schema", () => {
  assert.deepEqual(
    keys(
      roles,
      "CREATE TABLE t (a int)",
      "CREATE TABLE u (a int)",
      "CREATE SCHEMA sc GRANT SELECT ON t, u TO r GRANT USAGE ON SEQUENCE x_a_seq TO r " +
        "CREATE TABLE x (a serial) CREATE TABLE t (a int)",
    ),
    ["sequence sc.x_a_seq", "table public.u", "table sc.t"],
  );
});

test("an owner change moves the lists, owned sequences included", () => {
  const sql = [
    "DECLARE EXTERNAL ROLE o",
    roles,
    "CREATE TABLE t (a int, b serial)",
    "GRANT SELECT ON t TO r WITH GRANT OPTION",
    "GRANT SELECT (a) ON t TO q",
    "GRANT USAGE ON SEQUENCE t_b_seq TO q",
    "ALTER TABLE t OWNER TO o",
  ];
  const database = model(...sql);
  assert.deepEqual(
    Object.fromEntries(
      (database.privileges ?? []).map(({ items, target }) => [
        privilegesKey(target),
        [...new Set(items.map((item) => item.grantor))],
      ]),
    ),
    { "column public.t.a": ["o"], "sequence public.t_b_seq": ["o"], "table public.t": ["o"] },
  );
  assert.deepEqual(model(written(database)).privileges, database.privileges);
  // The new owner's default is no list.
  assert.deepEqual(
    keys(roles, "CREATE TABLE t (a int)", "GRANT SELECT ON t TO r", "ALTER TABLE t OWNER TO r"),
    [],
  );
});

test("an owned sequence with a recorded owner follows its table", () => {
  const database = model(
    roles,
    "CREATE TABLE t (a int)",
    "ALTER TABLE t OWNER TO r",
    "CREATE SEQUENCE os",
    "ALTER SEQUENCE os OWNER TO r",
    "ALTER SEQUENCE os OWNED BY t.a",
    "ALTER TABLE t OWNER TO q",
  );
  assert.equal(database.sequences?.[0]?.definition["postgresql:owner"], "q");
});

test("ALTER ROLE renames the lists and DROP ROLE names them", () => {
  const sql = ["CREATE ROLE a", "CREATE TABLE t (a int)", "GRANT SELECT (a) ON t TO a"];
  assert.deepEqual(lists(...sql, "ALTER ROLE a RENAME TO b"), {
    "column public.t.a": ["b=SELECT"],
  });
  assert.deepEqual(refused(...sql, "DROP ROLE a"), [
    [
      "DependentObject",
      'DROP ROLE a: role "a" cannot be dropped because some objects depend on it (privileges for column a of table t)',
    ],
  ]);
  assert.deepEqual(refused(...sql, "REVOKE SELECT (a) ON t FROM a", "DROP ROLE a"), []);
});

test("every catalog extension's routines and relations are covered", () => {
  for (const { name } of extensionCatalog) {
    for (const kind of ["TABLES", "SEQUENCES", "ROUTINES"]) {
      const fixed = fixedExtensionSchema(name);
      const schema = fixed ?? "app";
      // Relations of the system schema are refused.
      if (schema === "pg_catalog" && kind !== "ROUTINES") {
        continue;
      }
      model(
        roles,
        "CREATE SCHEMA app",
        `CREATE EXTENSION "${name}"${fixed === undefined ? " SCHEMA app" : ""}`,
        `GRANT ALL ON ALL ${kind} IN SCHEMA ${schema} TO r`,
      );
    }
  }
});

test("a migration does not set the owner an owned sequence gets from its table", () => {
  const state = (owner: string) =>
    model(
      roles,
      "CREATE TABLE t (a int)",
      `ALTER TABLE t OWNER TO ${owner}`,
      "CREATE SEQUENCE os",
      `ALTER SEQUENCE os OWNER TO ${owner}`,
      "ALTER SEQUENCE os OWNED BY t.a",
    );
  const before = state("r");
  const after = state("q");
  const text = Effect.runSync(script(upMigration(before, after), before, after));
  assert.match(text, /ALTER TABLE public\.t OWNER TO q;/);
  assert.doesNotMatch(text, /ALTER SEQUENCE/);
});
