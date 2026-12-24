// `ALTER SCHEMA … RENAME TO` and `OWNER TO` (ADR 0061 Decision 6.2): every object of the schema
// and every name qualified by it follows a rename.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { diffStructures } from "@uncutsql/core";
import type { DatabaseSchema, DiffDiagnostic } from "@uncutsql/core";

import { dialect } from "../src/index.ts";
import { withRoles } from "./declared-roles.ts";

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));

const model = (sql: string): DatabaseSchema =>
  Effect.runSync(dialect.toDatabaseSchema(parse(withRoles(sql))));

const diagnosticsOf = (sql: string): readonly DiffDiagnostic[] => {
  const result = Effect.runSync(Effect.result(dialect.toDatabaseSchema(parse(withRoles(sql)))));
  assert.ok(Result.isFailure(result), `${sql} maps to a model`);
  return (result.failure as { readonly diagnostics: readonly DiffDiagnostic[] }).diagnostics;
};

/** `script` replays to the model that `declared` gives. */
const equal = (script: string, declared: string) => {
  const diff = Effect.runSync(diffStructures(dialect, model(declared), model(script)));
  assert.deepEqual(diff.changes, [], script);
};

/** Every kind a schema holds, each read from another one of the schema. */
const everyKind = (schema: string) =>
  [
    `CREATE EXTENSION citext SCHEMA ${schema}`,
    `CREATE COLLATION ${schema}.c (locale = 'C')`,
    `CREATE TYPE ${schema}.mood AS ENUM ('a')`,
    `CREATE TYPE ${schema}.pair AS (a int, b text COLLATE ${schema}.c)`,
    `CREATE DOMAIN ${schema}.d AS int CHECK (VALUE > 0)`,
    `CREATE FUNCTION ${schema}.f(a ${schema}.mood) RETURNS int IMMUTABLE LANGUAGE sql RETURN 1`,
    `CREATE SEQUENCE ${schema}.q`,
    `CREATE TABLE ${schema}.t (id int PRIMARY KEY DEFAULT nextval('${schema}.q'), n text COLLATE ${schema}.c, m ${schema}.mood, k ${schema}.d CHECK (${schema}.f(m) > 0), e ${schema}.citext, p ${schema}.pair)`,
    `CREATE TABLE ${schema}.u (r int REFERENCES ${schema}.t, x serial)`,
    `CREATE INDEX i ON ${schema}.t (n COLLATE ${schema}.c)`,
    `CREATE VIEW ${schema}.v AS SELECT t.id, ${schema}.f(t.m) AS f, t.n COLLATE ${schema}.c AS n FROM ${schema}.t`,
    `CREATE VIEW ${schema}.w AS SELECT * FROM ${schema}.v`,
    `CREATE MATERIALIZED VIEW ${schema}.mv AS SELECT id FROM ${schema}.t`,
    `CREATE FUNCTION ${schema}.tg() RETURNS trigger LANGUAGE plpgsql AS 'begin return new; end'`,
    `CREATE TRIGGER tr BEFORE INSERT ON ${schema}.t FOR EACH ROW EXECUTE FUNCTION ${schema}.tg()`,
    `COMMENT ON TABLE ${schema}.t IS 'table'`,
    `COMMENT ON COLUMN ${schema}.t.n IS 'column'`,
    `COMMENT ON SCHEMA ${schema} IS 'schema'`,
    `COMMENT ON FUNCTION ${schema}.f(${schema}.mood) IS 'function'`,
    `COMMENT ON INDEX ${schema}.i IS 'index'`,
    `COMMENT ON VIEW ${schema}.v IS 'view'`,
    `COMMENT ON SEQUENCE ${schema}.q IS 'sequence'`,
    `COMMENT ON TYPE ${schema}.mood IS 'type'`,
  ]
    .map((statement) => `${statement};`)
    .join("\n");

test("the ALTER SCHEMA forms round-trip", () => {
  const source = [
    "ALTER SCHEMA a RENAME TO b",
    'ALTER SCHEMA "A" RENAME TO "B"',
    "ALTER SCHEMA a OWNER TO alice",
    "ALTER SCHEMA a OWNER TO CURRENT_ROLE",
    "ALTER SCHEMA a OWNER TO CURRENT_USER",
    "ALTER SCHEMA a OWNER TO SESSION_USER",
  ]
    .map((statement) => `${statement};`)
    .join("\n");
  const ast = parse(source);
  assert.equal(Effect.runSync(dialect.format(ast)), source);
  assert.deepEqual(parse(Effect.runSync(dialect.format(ast))), ast);
  assert.deepEqual(parse("alter schema a rename to b")[0], {
    _tag: "AlterSchemaRename",
    name: "a",
    target: "b",
  });
  for (const rejected of ["ALTER SCHEMA", "ALTER SCHEMA a", "ALTER SCHEMA a SET SCHEMA b"]) {
    assert.ok(
      Result.isFailure(Effect.runSync(Effect.result(dialect.parse(rejected)))),
      `${rejected} parses`,
    );
  }
});

test("a renamed schema takes every object and every reference with it", () => {
  equal(
    `CREATE SCHEMA s;\n${everyKind("s")}\nALTER SCHEMA s RENAME TO s2;`,
    `CREATE SCHEMA s2;\n${everyKind("s2")}`,
  );
});

test("references from other schemas follow: views, defaults and foreign keys", () => {
  const outside = (schema: string) =>
    [
      `CREATE TABLE public.o (id int REFERENCES ${schema}.t, z int DEFAULT nextval('${schema}.q'), y int DEFAULT ${schema}.f('a'), m ${schema}.mood)`,
      `CREATE VIEW public.ov AS SELECT v.id, w.f FROM ${schema}.v JOIN ${schema}.w ON v.id = w.id`,
      `CREATE FUNCTION public.reader() RETURNS bigint LANGUAGE sql RETURN (SELECT count(*) FROM ${schema}.t)`,
    ]
      .map((statement) => `${statement};`)
      .join("\n");
  equal(
    `CREATE SCHEMA s;\n${everyKind("s")}\n${outside("s")}\nALTER SCHEMA s RENAME TO s2;`,
    `CREATE SCHEMA s2;\n${everyKind("s2")}\n${outside("s2")}`,
  );
  // Later statements reach the objects under the new name only.
  equal(
    "CREATE SCHEMA s; CREATE TABLE s.t (x int); ALTER SCHEMA s RENAME TO s2; INSERT INTO s2.t VALUES (1)",
    "CREATE SCHEMA s2; CREATE TABLE s2.t (x int)",
  );
  assert.deepEqual(
    diagnosticsOf(
      "CREATE SCHEMA s; CREATE TABLE s.t (x int); ALTER SCHEMA s RENAME TO s2; CREATE VIEW v AS SELECT x FROM s.t",
    ).map((item) => item.code),
    ["UndeclaredTable"],
  );
});

test("renaming public leaves it absent and gives an ordinary schema", () => {
  const renamed = model(
    "CREATE COLLATION c (locale = 'C'); CREATE TABLE t (n text COLLATE c, m text COLLATE \"C\"); ALTER SCHEMA public RENAME TO app",
  );
  assert.deepEqual(renamed.namespaces, [{ identity: { name: "app" }, name: "app", options: {} }]);
  equal(
    "CREATE COLLATION c (locale = 'C'); CREATE TABLE t (n text COLLATE c, m text COLLATE \"C\"); ALTER SCHEMA public RENAME TO app",
    "DROP SCHEMA public; CREATE SCHEMA app; CREATE COLLATION app.c (locale = 'C'); CREATE TABLE app.t (n text COLLATE app.c, m text COLLATE \"C\")",
  );
  assert.deepEqual(
    diagnosticsOf("ALTER SCHEMA public RENAME TO app; CREATE TABLE t (x int)").map(
      (item) => item.message,
    ),
    ["no schema has been selected to create in"],
  );
});

test("a rename is refused as PostgreSQL refuses it", () => {
  const [taken] = diagnosticsOf(
    "CREATE SCHEMA a; CREATE SCHEMA b; CREATE TABLE a.t (x int); ALTER SCHEMA a RENAME TO b",
  );
  assert.equal(taken!.code, "DuplicateNamespace");
  assert.match(taken!.message, /schema "b" already exists/);
  assert.equal(
    diagnosticsOf("ALTER SCHEMA public RENAME TO public")[0]!.code,
    "DuplicateNamespace",
  );
  const [missing] = diagnosticsOf("ALTER SCHEMA nope RENAME TO b");
  assert.equal(missing!.code, "UndeclaredNamespace");
  assert.match(missing!.message, /schema "nope" does not exist/);
  assert.deepEqual(
    diagnosticsOf("CREATE SCHEMA a; ALTER SCHEMA a RENAME TO pg_a").map((item) => item.code),
    ["ReservedNamespaceName"],
  );
});

test("OWNER TO records a named role and leaves role words out", () => {
  const owner = (sql: string) => model(sql).namespaces!.find((item) => item.name === "s")!.options;
  assert.deepEqual(owner("CREATE SCHEMA s; ALTER SCHEMA s OWNER TO alice"), {
    "postgresql:owner": "alice",
  });
  for (const word of ["CURRENT_ROLE", "CURRENT_USER", "SESSION_USER"]) {
    assert.deepEqual(
      owner(`CREATE SCHEMA s AUTHORIZATION alice; ALTER SCHEMA s OWNER TO ${word}`),
      {},
    );
  }
  equal("CREATE SCHEMA s; ALTER SCHEMA s OWNER TO alice", "CREATE SCHEMA s AUTHORIZATION alice");
  assert.equal(
    model("CREATE SCHEMA s AUTHORIZATION alice; ALTER SCHEMA s RENAME TO r").namespaces!.find(
      (item) => item.name === "r",
    )!.options!["postgresql:owner"],
    "alice",
  );
  assert.equal(diagnosticsOf("ALTER SCHEMA nope OWNER TO alice")[0]!.code, "UndeclaredNamespace");
});

test("the data flow renames each table of the schema, as SET SCHEMA does", () => {
  const found = Effect.runSync(
    dialect.toDataFlow!(
      parse(
        withRoles(
          "CREATE SCHEMA s; CREATE TABLE s.a (x int); CREATE TABLE s.b (y int); CREATE TABLE c (z int); ALTER SCHEMA s RENAME TO r; ALTER SCHEMA r OWNER TO alice",
        ),
      ),
    ),
  );
  const steps = found
    .filter((flow) => flow.statement >= 5)
    .map((flow) => (flow._tag === "StructureFlow" ? flow.steps : flow._tag));
  assert.deepEqual(steps, [
    [
      {
        _tag: "TableRenamed",
        from: { name: "a", schema: "s" },
        to: { name: "a", schema: "r" },
      },
      {
        _tag: "TableRenamed",
        from: { name: "b", schema: "s" },
        to: { name: "b", schema: "r" },
      },
    ],
    [],
  ]);
});
