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
    "DROP SCHEMA IF EXISTS a, b CASCADE",
    'DROP SCHEMA "Audit Log"',
    "ALTER EXTENSION citext UPDATE TO '1.8'",
    "ALTER EXTENSION citext UPDATE",
    'ALTER EXTENSION "uuid-ossp" SET SCHEMA tools',
    "DROP EXTENSION IF EXISTS citext, hstore CASCADE",
    'ALTER EXTENSION "uuid-ossp" UPDATE TO v2',
    "DROP EXTENSION citext",
    'DROP EXTENSION "uuid-ossp"',
    "ALTER EXTENSION e ADD TABLE s.t",
    "ALTER EXTENSION e DROP SCHEMA s",
    "ALTER EXTENSION e ADD FUNCTION f(INTEGER, VARIADIC TEXT[])",
    "ALTER EXTENSION e ADD AGGREGATE s.a(*)",
    "ALTER EXTENSION e ADD AGGREGATE s.a(DOUBLE PRECISION ORDER BY INTEGER)",
    "ALTER EXTENSION e ADD CAST (INTEGER AS TEXT)",
    "ALTER EXTENSION e DROP OPERATOR s.=== (NONE, INTEGER)",
    "ALTER EXTENSION e ADD OPERATOR FAMILY s.f USING btree",
    "ALTER EXTENSION e ADD PROCEDURAL LANGUAGE l",
    "ALTER EXTENSION e ADD TRANSFORM FOR INTEGER LANGUAGE plpgsql",
    "ALTER EXTENSION e ADD TEXT SEARCH PARSER s.p",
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
    ["ALTER EXTENSION e ADD INDEX i", /an object kind that ALTER EXTENSION adds or drops/],
    ["ALTER EXTENSION e ADD AGGREGATE a", /./],
    ["ALTER EXTENSION e UPDATE TO", /./],
    ["DROP EXTENSION", /./],
    ["DROP EXTENSION e,", /./],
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

/** The model without the default `plpgsql`, which these tests leave alone. */
const state = (sql: string): DatabaseSchema => {
  const { extensions, ...rest } = model(sql);
  const others = extensions?.filter((item) => item.name !== "plpgsql") ?? [];
  return others.length === 0 ? rest : { ...rest, extensions: others };
};

test("ALTER EXTENSION … UPDATE without TO pins the catalog's default version", () => {
  assert.deepEqual(
    state("CREATE EXTENSION citext VERSION '1.5'; ALTER EXTENSION citext UPDATE").extensions,
    [{ name: "citext", schema: "public", version: "1.8" }],
  );
  assert.deepEqual(state("CREATE EXTENSION pgcrypto; ALTER EXTENSION pgcrypto UPDATE").extensions, [
    { name: "pgcrypto", schema: "public", version: "1.4" },
  ]);
});

test("ALTER EXTENSION … UPDATE without TO unpins an extension the catalog does not list", () => {
  assert.deepEqual(
    state("CREATE EXTENSION postgis VERSION '3.4'; ALTER EXTENSION postgis UPDATE").extensions,
    [{ name: "postgis", schema: "public" }],
  );
  fails("ALTER EXTENSION citext UPDATE", "UndeclaredExtension", /^ALTER EXTENSION citext: /);
});

test("ALTER EXTENSION … SET SCHEMA moves the extension and what the model names through it", () => {
  const moved = state(`CREATE SCHEMA a; CREATE SCHEMA b;
    CREATE EXTENSION citext SCHEMA a;
    CREATE TABLE t (c a.citext);
    CREATE FUNCTION f(x a.citext) RETURNS a.citext LANGUAGE sql AS 'select x';
    ALTER EXTENSION citext SET SCHEMA b`);
  assert.deepEqual(moved.extensions, [{ name: "citext", schema: "b" }]);
  const same = state(`CREATE SCHEMA a; CREATE SCHEMA b;
    CREATE EXTENSION citext SCHEMA b;
    CREATE TABLE t (c b.citext);
    CREATE FUNCTION f(x b.citext) RETURNS b.citext LANGUAGE sql AS 'select x'`);
  equal(
    `CREATE SCHEMA a; CREATE SCHEMA b;
    CREATE EXTENSION citext SCHEMA a;
    CREATE TABLE t (c a.citext);
    CREATE FUNCTION f(x a.citext) RETURNS a.citext LANGUAGE sql AS 'select x';
    ALTER EXTENSION citext SET SCHEMA b`,
    `CREATE SCHEMA a; CREATE SCHEMA b;
    CREATE EXTENSION citext SCHEMA b;
    CREATE TABLE t (c b.citext);
    CREATE FUNCTION f(x b.citext) RETURNS b.citext LANGUAGE sql AS 'select x'`,
  );
  void same;
});

test("ALTER EXTENSION … SET SCHEMA failures", () => {
  fails(
    "CREATE EXTENSION citext; ALTER EXTENSION citext SET SCHEMA nowhere",
    "UndeclaredNamespace",
    /schema "nowhere" does not exist/,
  );
  fails(
    "ALTER EXTENSION citext SET SCHEMA public",
    "UndeclaredExtension",
    /^ALTER EXTENSION citext: /,
  );
  // Setting the schema it is in is no change.
  assert.deepEqual(
    state("CREATE EXTENSION citext; ALTER EXTENSION citext SET SCHEMA public").extensions,
    [{ name: "citext", schema: "public" }],
  );
});

test("ALTER EXTENSION … SET SCHEMA of an extension the catalog does not list moves it alone", () => {
  assert.deepEqual(
    state("CREATE SCHEMA s; CREATE EXTENSION postgis; ALTER EXTENSION postgis SET SCHEMA s")
      .extensions,
    [{ name: "postgis", schema: "s" }],
  );
});

test("DROP EXTENSION takes lists, IF EXISTS and RESTRICT", () => {
  const two = "CREATE EXTENSION citext; CREATE EXTENSION hstore";
  assert.equal(state(`${two}; DROP EXTENSION citext, hstore`).extensions, undefined);
  assert.equal(state(`${two}; DROP EXTENSION citext, hstore RESTRICT`).extensions, undefined);
  assert.deepEqual(state(`${two}; DROP EXTENSION IF EXISTS citext, nothing`).extensions, [
    { name: "hstore", schema: "public" },
  ]);
  // All or none: the failing name leaves the others declared.
  fails(
    `${two}; DROP EXTENSION citext, nothing`,
    "UndeclaredExtension",
    /^DROP EXTENSION citext, nothing: /,
  );
  fails(
    `${two}; CREATE TABLE t (a citext); DROP EXTENSION hstore, citext`,
    "DependentObject",
    /column a of table public\.t/,
  );
});

test("DROP EXTENSION … CASCADE drops the objects that use the extension", () => {
  const dropped = state(`CREATE EXTENSION citext;
    CREATE TABLE t (id int, a citext, b text);
    CREATE VIEW v AS SELECT id, a FROM t;
    CREATE FUNCTION f(x citext) RETURNS int LANGUAGE sql AS 'select 1';
    DROP EXTENSION citext CASCADE`);
  equal(
    `CREATE EXTENSION citext;
    CREATE TABLE t (id int, a citext, b text);
    CREATE VIEW v AS SELECT id, a FROM t;
    CREATE FUNCTION f(x citext) RETURNS int LANGUAGE sql AS 'select 1';
    DROP EXTENSION citext CASCADE`,
    "CREATE TABLE t (id int, b text)",
  );
  assert.equal(dropped.extensions, undefined);
  fails(
    "CREATE EXTENSION citext; CREATE TABLE t (a citext); DROP EXTENSION citext",
    "DependentObject",
    /column a of table public\.t depends on extension citext/,
  );
  fails(
    "CREATE EXTENSION citext; DECLARE EXTERNAL TABLE auth.u (a public.citext); DROP EXTENSION citext CASCADE",
    "DependentObject",
    /external table auth\.u depends on extension citext, and DROP EXTENSION … CASCADE does not drop it/,
  );
});

test("DROP EXTENSION … CASCADE drops an index of the extension's operator class", () => {
  equal(
    "CREATE EXTENSION pg_trgm; CREATE TABLE t (a text); CREATE INDEX i ON t USING gin (a gin_trgm_ops); DROP EXTENSION pg_trgm CASCADE",
    "CREATE TABLE t (a text)",
  );
});

test("DROP EXTENSION … CASCADE drops the columns of its types in the data flow", () => {
  const script = `CREATE EXTENSION citext; CREATE TABLE t (id integer, a citext);
    CREATE TABLE w (z integer, c citext);`;
  const steps = (drop: string) =>
    Effect.runSync(
      Effect.flatMap(dialect.parse(`${script} ${drop}`), (ast) => dialect.toDataFlow!(ast)),
    )
      .flatMap((flow) => (flow._tag === "StructureFlow" ? flow.steps : []))
      .filter((step) => step._tag !== "TableCreated")
      .map((step) =>
        step._tag === "ColumnDropped" ? [step._tag, step.table.name, step.column] : step._tag,
      );
  assert.deepEqual(steps("DROP EXTENSION citext CASCADE;"), [
    ["ColumnDropped", "t", "a"],
    ["ColumnDropped", "w", "c"],
  ]);
  assert.deepEqual(steps("DROP EXTENSION IF EXISTS nothing CASCADE;"), []);
});

test("DROP EXTENSION … CASCADE that would leave a table without columns is refused", () => {
  fails(
    "CREATE EXTENSION citext; CREATE TABLE t (a citext); DROP EXTENSION citext CASCADE",
    "IncompatibleChange",
    /a is the last column of table public\.t/,
  );
});
