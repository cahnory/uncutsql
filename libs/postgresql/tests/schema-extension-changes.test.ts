// `DROP SCHEMA`, `ALTER EXTENSION … UPDATE TO`, `DROP EXTENSION` and `COMMENT ON … IS NULL` (ADR
// 0036 slice S5-5): round trips, application in source order and each precondition failure with
// its statement.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { diffStructures } from "@uncutsql/core";
import type { DatabaseSchema, DiffDiagnostic } from "@uncutsql/core";

import { dialect } from "../src/index.ts";

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));

const model = (sql: string): DatabaseSchema => Effect.runSync(dialect.toDatabaseSchema(parse(sql)));

const diagnosticsOf = (sql: string): readonly DiffDiagnostic[] => {
  const result = Effect.runSync(Effect.result(dialect.toDatabaseSchema(parse(sql))));
  assert.ok(Result.isFailure(result), `${sql} maps to a model`);
  return (result.failure as { readonly diagnostics: readonly DiffDiagnostic[] }).diagnostics;
};

const equal = (script: string, declared: string) => {
  const diff = Effect.runSync(diffStructures(dialect, model(declared), model(script)));
  assert.deepEqual(diff.changes, [], script);
};

/** The last statement of `sql`, and only it, fails with `code`. */
const fails = (sql: string, code: string, message: RegExp) => {
  const found = diagnosticsOf(sql);
  assert.deepEqual(
    found.map((item) => [item.code, item.statement]),
    [[code, parse(sql).length - 1]],
    `${sql}: ${found.map((item) => item.message).join("; ")}`,
  );
  assert.match(found[0]!.message, message);
};

test("the schema, extension and comment removal forms round-trip", () => {
  const source = [
    "DROP SCHEMA app",
    'DROP SCHEMA "Audit Log"',
    "ALTER EXTENSION citext UPDATE TO '1.8'",
    'ALTER EXTENSION "uuid-ossp" UPDATE TO v2',
    "DROP EXTENSION citext",
    'DROP EXTENSION "uuid-ossp"',
    "COMMENT ON TABLE app.t IS NULL",
    "COMMENT ON FUNCTION f(INTEGER) IS NULL",
    "COMMENT ON CONSTRAINT k ON t IS NULL",
  ]
    .map((statement) => `${statement};`)
    .join("\n");
  const ast = parse(source);
  const written = Effect.runSync(dialect.format(ast));
  assert.equal(written, source);
  assert.deepEqual(parse(written), ast);
});

test("other forms are rejected by name", () => {
  for (const [sql, message] of [
    ["DROP SCHEMA IF EXISTS s", /DROP SCHEMA IF EXISTS is not supported yet/],
    ["DROP SCHEMA s CASCADE", /DROP SCHEMA … CASCADE is not supported yet/],
    ["DROP SCHEMA a, b", /DROP SCHEMA of several objects is not supported yet/],
    ["DROP EXTENSION IF EXISTS e", /DROP EXTENSION IF EXISTS is not supported yet/],
    ["DROP EXTENSION e RESTRICT", /DROP EXTENSION … RESTRICT is not supported yet/],
    ["ALTER EXTENSION e UPDATE", /UPDATE without TO is not supported yet/],
    ["ALTER EXTENSION e SET SCHEMA s", /actions other than UPDATE TO are not supported yet/],
    ["COMMENT ON TABLE t IS ''", /write IS NULL to remove a comment/],
  ] as const) {
    const result = Effect.runSync(Effect.result(dialect.parse(sql)));
    assert.ok(Result.isFailure(result), sql);
    assert.match(String(result.failure), message, sql);
  }
});

test("DROP SCHEMA removes an empty schema and its comment", () => {
  equal(
    "CREATE SCHEMA s; COMMENT ON SCHEMA s IS 'x'; CREATE TABLE s.t (a int); DROP TABLE s.t; DROP SCHEMA s",
    "",
  );
  equal("CREATE SCHEMA s; DROP SCHEMA s; CREATE SCHEMA s", "CREATE SCHEMA s");
});

test("DROP SCHEMA failures", () => {
  fails("DROP SCHEMA s", "UndeclaredNamespace", /^DROP SCHEMA s: schema s is not declared/);
  fails(
    "DECLARE EXTERNAL TABLE auth.users (id int); DROP SCHEMA auth",
    "UndeclaredNamespace",
    /schema auth is not declared/,
  );
  fails("DROP SCHEMA public", "IncompatibleChange", /exists in every database/);
  for (const [content, what] of [
    ["CREATE TABLE s.t (a int)", /table s\.t depends on schema s/],
    ["CREATE VIEW s.v AS SELECT 1 AS a", /view s\.v depends/],
    ["CREATE SEQUENCE s.q", /sequence s\.q depends/],
    ["CREATE FUNCTION s.f() RETURNS int LANGUAGE sql AS 'select 1'", /function s\.f depends/],
    ["CREATE TYPE s.e AS ENUM ('a')", /type s\.e depends/],
    ["CREATE EXTENSION citext SCHEMA s", /extension citext depends/],
  ] as const) {
    fails(`CREATE SCHEMA s; ${content}; DROP SCHEMA s`, "DependentObject", what);
  }
  // The external declaration is also refused in a managed schema while the schema stays.
  const found = diagnosticsOf("CREATE SCHEMA s; DECLARE EXTERNAL TABLE s.t (a int); DROP SCHEMA s");
  assert.ok(
    found.some(
      (item) => item.code === "DependentObject" && /external table s\.t/.test(item.message),
    ),
  );
});

test("ALTER EXTENSION takes the version as written", () => {
  equal(
    "CREATE EXTENSION citext VERSION '1.6'; ALTER EXTENSION citext UPDATE TO '1.8'",
    "CREATE EXTENSION citext VERSION '1.8'",
  );
  fails(
    "ALTER EXTENSION citext UPDATE TO '1.8'",
    "UndeclaredExtension",
    /^ALTER EXTENSION citext: extension citext is not declared/,
  );
  fails(
    "DECLARE EXTERNAL EXTENSION citext SCHEMA ext; ALTER EXTENSION citext UPDATE TO '1.8'",
    "UndeclaredExtension",
    /is external/,
  );
});

test("DROP EXTENSION removes an unused extension and its comment", () => {
  equal(
    "CREATE EXTENSION citext; COMMENT ON EXTENSION citext IS 'x'; CREATE TABLE t (a citext); ALTER TABLE t ALTER COLUMN a TYPE text USING a::text; DROP EXTENSION citext",
    "CREATE TABLE t (a text)",
  );
  equal(
    "CREATE EXTENSION citext; DROP EXTENSION citext; CREATE EXTENSION citext",
    "CREATE EXTENSION citext",
  );
  // A built-in function that an extension overloads does not use it.
  equal(
    "CREATE EXTENSION pgcrypto; CREATE TABLE t (a uuid DEFAULT gen_random_uuid()); DROP EXTENSION pgcrypto",
    "CREATE TABLE t (a uuid DEFAULT gen_random_uuid())",
  );
  const found = diagnosticsOf(
    "CREATE EXTENSION citext; DROP EXTENSION citext; CREATE TABLE t (a citext)",
  );
  assert.deepEqual(
    found.map((item) => [item.code, item.statement]),
    [["UndeclaredType", 2]],
  );
  assert.doesNotMatch(found[0]!.message, /declared later/);
});

test("DROP EXTENSION failures", () => {
  fails("DROP EXTENSION citext", "UndeclaredExtension", /^DROP EXTENSION citext: /);
  fails(
    "DECLARE EXTERNAL EXTENSION citext SCHEMA ext; DROP EXTENSION citext",
    "UndeclaredExtension",
    /is external/,
  );
  const uuid = 'CREATE EXTENSION "uuid-ossp"';
  for (const [script, user] of [
    ["CREATE EXTENSION citext; CREATE TABLE t (a citext)", /column a of table public\.t/],
    [
      "CREATE EXTENSION citext; CREATE TABLE t (a text CHECK (a::citext <> 'x'))",
      /table public\.t/,
    ],
    ["CREATE EXTENSION citext; CREATE VIEW v AS SELECT 'a'::citext AS a", /view public\.v/],
    [
      "CREATE EXTENSION citext; DECLARE EXTERNAL TABLE auth.u (a public.citext)",
      /external table auth\.u/,
    ],
    [
      "CREATE EXTENSION citext; DECLARE EXTERNAL FUNCTION auth.f(public.citext) RETURNS int",
      /external function auth\.f/,
    ],
    [
      "CREATE EXTENSION citext; CREATE FUNCTION f(a citext) RETURNS int LANGUAGE sql AS 'select 1'",
      /function public\.f/,
    ],
    [
      `${uuid}; CREATE TABLE t (a uuid DEFAULT public.uuid_generate_v4())`,
      /column a of table public\.t/,
    ],
    [`${uuid}; CREATE TABLE t (a uuid DEFAULT uuid_generate_v4())`, /column a of table public\.t/],
    [
      "CREATE EXTENSION pg_trgm; CREATE TABLE t (a text); CREATE INDEX i ON t USING gin (a gin_trgm_ops)",
      /index public\.i/,
    ],
    [
      "CREATE EXTENSION btree_gist; CREATE TABLE t (a int); CREATE INDEX i ON t USING gist (a)",
      /index public\.i/,
    ],
    [
      "CREATE EXTENSION vector; CREATE TABLE t (a int); CREATE INDEX i ON t USING hnsw ((a::vector(3)) vector_l2_ops)",
      /index public\.i/,
    ],
  ] as const) {
    const name = /CREATE EXTENSION ("[^"]+"|\w+)/.exec(script)![1]!;
    fails(`${script}; DROP EXTENSION ${name}`, "DependentObject", user);
  }
});

test("COMMENT ON … IS NULL removes the comment", () => {
  const declared =
    "CREATE TABLE t (a int, CONSTRAINT k UNIQUE (a)); CREATE VIEW v AS SELECT 1 AS a";
  const targets = [
    "TABLE t",
    "COLUMN t.a",
    "CONSTRAINT k ON t",
    "VIEW v",
    "COLUMN v.a",
    "SCHEMA public",
  ];
  equal(
    [
      declared,
      ...targets.flatMap((target) => [
        `COMMENT ON ${target} IS 'x'`,
        `COMMENT ON ${target} IS NULL`,
      ]),
    ].join("; "),
    declared,
  );
  // Without a comment the removal has no effect.
  equal(`${declared}; COMMENT ON TABLE t IS NULL`, declared);
});

test("COMMENT ON … IS NULL failures", () => {
  fails("COMMENT ON TABLE t IS NULL", "UndeclaredTable", /^COMMENT ON TABLE public\.t: /);
  fails("COMMENT ON INDEX i IS NULL", "UndeclaredCommentTarget", /public\.i/);
});
