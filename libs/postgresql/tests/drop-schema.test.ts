// `DROP SCHEMA` with lists, `IF EXISTS`, `CASCADE` and `RESTRICT`, `public` included, and the 3F000
// refusal of an unqualified `CREATE` once `public` is gone (ADR 0061 Decisions 2.6 and 6.2).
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

/** `script` replays to the model that `declared` gives. */
const equal = (script: string, declared: string) => {
  const diff = Effect.runSync(diffStructures(dialect, model(declared), model(script)));
  assert.deepEqual(diff.changes, [], script);
};

const touch =
  "CREATE FUNCTION s.touch() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';";
const one = "CREATE FUNCTION s.f() RETURNS int IMMUTABLE LANGUAGE sql AS 'select 1';";

test("the drop forms round-trip and keep what was written", () => {
  const source = ["DROP SCHEMA a", "DROP SCHEMA IF EXISTS a, b CASCADE", "DROP SCHEMA a, b"]
    .map((statement) => `${statement};`)
    .join("\n");
  const ast = parse(source);
  assert.equal(Effect.runSync(dialect.format(ast)), source);
  assert.deepEqual(parse(Effect.runSync(dialect.format(ast))), ast);
  const [, second, third] = parse(source.replace("a, b;", "a, b RESTRICT;"));
  assert.deepEqual(
    [second, third].map((item) => (item as { schemas?: unknown }).schemas),
    [
      ["a", "b"],
      ["a", "b"],
    ],
  );
  assert.equal((third as { cascade?: unknown }).cascade, undefined);
});

test("a list is dropped together, or not at all", () => {
  equal("CREATE SCHEMA a; CREATE SCHEMA b; DROP SCHEMA a, b", "");
  const found = diagnosticsOf(
    "CREATE SCHEMA a; CREATE SCHEMA b; CREATE TABLE b.t (x int); DROP SCHEMA a, b",
  );
  assert.deepEqual(
    found.map((item) => item.code),
    ["DependentObject"],
  );
  assert.match(found[0]!.message, /^DROP SCHEMA a, b: table b\.t depends on schema b/);
  equal(
    "CREATE SCHEMA a; CREATE SCHEMA b; DROP SCHEMA a, a; CREATE SCHEMA a",
    "CREATE SCHEMA a; CREATE SCHEMA b",
  );
});

test("IF EXISTS skips a missing name, RESTRICT is the default", () => {
  equal("CREATE SCHEMA a; DROP SCHEMA IF EXISTS x, a, y", "");
  equal("DROP SCHEMA IF EXISTS x", "");
  equal("CREATE SCHEMA a; DROP SCHEMA a RESTRICT", "");
  const found = diagnosticsOf("CREATE SCHEMA a; DROP SCHEMA a, x");
  assert.deepEqual(
    found.map((item) => item.code),
    ["UndeclaredNamespace"],
  );
  const held = diagnosticsOf(
    "CREATE SCHEMA a; CREATE SEQUENCE a.q; DROP SCHEMA IF EXISTS a RESTRICT",
  );
  assert.deepEqual(
    held.map((item) => item.code),
    ["DependentObject"],
  );
});

test("DROP SCHEMA … CASCADE drops every kind of object and its comments", () => {
  equal(
    `CREATE SCHEMA s; COMMENT ON SCHEMA s IS 'x';
      CREATE TABLE s.t (a int); COMMENT ON TABLE s.t IS 'y';
      CREATE VIEW s.v AS SELECT a FROM s.t; CREATE SEQUENCE s.q;
      ${one} CREATE TYPE s.e AS ENUM ('a'); CREATE DOMAIN s.d AS int;
      CREATE TYPE s.c AS (x int); CREATE EXTENSION citext SCHEMA s;
      DROP SCHEMA s CASCADE`,
    "",
  );
});

test("DROP SCHEMA … CASCADE drops the views that read its tables, and their readers", () => {
  equal(
    `CREATE SCHEMA s; CREATE TABLE s.p (id int); CREATE VIEW v AS SELECT id FROM s.p;
      CREATE VIEW w AS SELECT id FROM v; CREATE TABLE keep (a int); DROP SCHEMA s CASCADE`,
    "CREATE TABLE keep (a int)",
  );
});

test("DROP SCHEMA … CASCADE drops the foreign keys that reference its tables", () => {
  equal(
    `CREATE SCHEMA s; CREATE TABLE s.p (id int PRIMARY KEY); CREATE TABLE c (p int REFERENCES s.p, q int);
      DROP SCHEMA s CASCADE`,
    "CREATE TABLE c (p int, q int)",
  );
});

test("DROP SCHEMA … CASCADE drops the defaults that use its sequences", () => {
  equal(
    `CREATE SCHEMA s; CREATE SEQUENCE s.q; CREATE TABLE t (n int DEFAULT nextval('s.q'), m int);
      DROP SCHEMA s CASCADE`,
    "CREATE TABLE t (n int, m int)",
  );
});

test("DROP SCHEMA … CASCADE drops the triggers that call its functions", () => {
  equal(
    `CREATE SCHEMA s; ${touch} CREATE TABLE t (a int);
      CREATE TRIGGER x BEFORE UPDATE ON t FOR EACH ROW EXECUTE FUNCTION s.touch();
      DROP SCHEMA s CASCADE`,
    "CREATE TABLE t (a int)",
  );
});

test("DROP SCHEMA … CASCADE drops what calls its functions", () => {
  equal(
    `CREATE SCHEMA s; ${one}
      CREATE TABLE t (a int, b int DEFAULT s.f(), CONSTRAINT ck CHECK (s.f() > a), g int GENERATED ALWAYS AS (a + s.f()) STORED);
      CREATE INDEX i ON t ((a + s.f())); CREATE VIEW v AS SELECT s.f() AS n;
      CREATE FUNCTION g() RETURNS int LANGUAGE sql RETURN s.f();
      DROP SCHEMA s CASCADE`,
    "CREATE TABLE t (a int, b int)",
  );
});

test("DROP SCHEMA … CASCADE drops the columns and defaults that use its types", () => {
  equal(
    `CREATE SCHEMA s; CREATE TYPE s.e AS ENUM ('a'); CREATE DOMAIN s.d AS int;
      CREATE TABLE t (a int, e s.e, d s.d, f int DEFAULT 1); DROP SCHEMA s CASCADE`,
    "CREATE TABLE t (a int, f int DEFAULT 1)",
  );
});

test("DROP SCHEMA … CASCADE refuses what it cannot drop, and changes nothing", () => {
  const external = diagnosticsOf(
    "CREATE SCHEMA s; DECLARE EXTERNAL TABLE s.t (a int); DROP SCHEMA s CASCADE",
  );
  assert.ok(external.some((item) => /external table s\.t depends on schema s/.test(item.message)));
  const used = diagnosticsOf(
    `CREATE SCHEMA s; CREATE TABLE s.t (a int); CREATE COLLATION s.c (provider = icu, locale = 'und');
      CREATE TABLE u (b text COLLATE s.c); DROP SCHEMA s CASCADE`,
  );
  assert.deepEqual(
    used.map((item) => item.code),
    ["DependentObject"],
  );
  assert.match(used[0]!.message, /collation s\.c is used by/);
});

test("public is dropped like any schema, and an unqualified CREATE is refused", () => {
  assert.deepEqual(
    (model("DROP SCHEMA public").namespaces ?? []).map((item) => item.name),
    [],
  );
  assert.deepEqual(model("CREATE TABLE t (a int); DROP SCHEMA public CASCADE").tables, []);
  assert.deepEqual(
    (model("DROP SCHEMA public; CREATE SCHEMA public").namespaces ?? []).map((item) => item.name),
    ["public"],
  );
  const held = diagnosticsOf("CREATE TABLE t (a int); DROP SCHEMA public");
  assert.deepEqual(
    held.map((item) => item.code),
    ["DependentObject"],
  );
  for (const create of [
    "CREATE TABLE t (a int)",
    "CREATE VIEW v AS SELECT 1 AS a",
    "CREATE SEQUENCE q",
    "CREATE FUNCTION f() RETURNS int LANGUAGE sql AS 'select 1'",
    "CREATE TYPE e AS ENUM ('a')",
    "CREATE TYPE c AS (x int)",
    "CREATE DOMAIN d AS int",
    "CREATE COLLATION c (provider = icu, locale = 'und')",
    "CREATE TABLE t AS SELECT 1 AS a",
  ]) {
    const found = diagnosticsOf(`DROP SCHEMA public; ${create}`);
    assert.deepEqual(
      found.map((item) => item.code),
      ["UndeclaredNamespace"],
      create,
    );
    assert.equal(found[0]!.message, "no schema has been selected to create in", create);
  }
  // A written schema that is missing keeps its message.
  const written = diagnosticsOf("DROP SCHEMA public; CREATE TABLE public.t (a int)");
  assert.match(written[0]!.message, /Table public\.t is in schema public, which no earlier/);
  // An unqualified reference to a missing object keeps its usual refusal.
  assert.deepEqual(
    diagnosticsOf("DROP SCHEMA public; DROP TABLE t").map((item) => item.code),
    ["UndeclaredTable"],
  );
});
