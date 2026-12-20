// schemaDependencies (ADR 0062 Decision 2): the keys a document declares and needs.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { orderSchemaDocuments } from "@uncutsql/core";

import { dialect } from "../src/index.ts";

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));

const key = (kind: "relation" | "type", schema: string, name: string) => ({
  key: JSON.stringify([null, schema, name]),
  kind,
});

const schemaKey = (name: string) => ({ key: name, kind: "schema" });

const dependencies = (sql: string) => dialect.schemaDependencies!(parse(sql));

const declared = (sql: string) => dependencies(sql).declares;

/** The needs as `[key, label]` pairs. */
const needed = (sql: string) =>
  dependencies(sql).needs.map((item) => [item.key, item.label] as const);

test("every declaring statement declares the key of its name", () => {
  const cases: readonly (readonly [string, readonly { key: string; kind: string }[]])[] = [
    ["CREATE TABLE a (id integer);", [key("relation", "public", "a")]],
    ["CREATE TABLE a AS SELECT 1 AS x;", [key("relation", "public", "a")]],
    ["CREATE UNLOGGED TABLE a AS SELECT 1 AS x;", [key("relation", "public", "a")]],
    ["CREATE VIEW v AS SELECT 1 AS x;", [key("relation", "public", "v")]],
    ["CREATE MATERIALIZED VIEW v AS SELECT 1 AS x;", [key("relation", "public", "v")]],
    ["DECLARE EXTERNAL TABLE e (id integer);", [key("relation", "public", "e")]],
    [
      "CREATE TABLE a (id integer); CREATE INDEX ia ON a (id);",
      [key("relation", "public", "a"), key("relation", "public", "ia")],
    ],
    ["CREATE INDEX ib ON s.b (id);", [key("relation", "s", "ib")]],
    ["CREATE TYPE t AS ENUM ('a');", [key("type", "public", "t")]],
    ["CREATE TYPE t AS (x integer);", [key("type", "public", "t")]],
    ["CREATE TYPE t;", [key("type", "public", "t")]],
    ["CREATE DOMAIN d AS integer;", [key("type", "public", "d")]],
    ["DECLARE EXTERNAL TYPE public.t AS ENUM ('a');", [key("type", "public", "t")]],
    ["CREATE SCHEMA s;", [schemaKey("s")]],
  ];
  for (const [sql, keys] of cases) {
    assert.deepEqual(declared(sql), keys, sql);
  }
});

test("a range type declares its multirange type, derived or written", () => {
  assert.deepEqual(declared("CREATE TYPE r AS RANGE (subtype = integer);"), [
    key("type", "public", "r"),
    key("type", "public", "r_multirange"),
  ]);
  assert.deepEqual(declared("CREATE TYPE myrange AS RANGE (subtype = integer);"), [
    key("type", "public", "myrange"),
    key("type", "public", "mymultirange"),
  ]);
  assert.deepEqual(
    declared("CREATE TYPE r AS RANGE (subtype = integer, multirange_type_name = many);"),
    [key("type", "public", "r"), key("type", "public", "many")],
  );
});

test("a rename or a move declares the new name", () => {
  const rows: readonly (readonly [string, { key: string; kind: string }[]])[] = [
    ["ALTER TABLE a RENAME TO b;", [key("relation", "public", "b")]],
    ["ALTER TABLE a SET SCHEMA s;", [key("relation", "s", "a")]],
    ["ALTER INDEX i RENAME TO j;", [key("relation", "public", "j")]],
    ["ALTER TYPE t RENAME TO u;", [key("type", "public", "u")]],
    ["ALTER TYPE t SET SCHEMA s;", [key("type", "s", "t")]],
    ["ALTER DOMAIN d RENAME TO e;", [key("type", "public", "e")]],
    ["ALTER DOMAIN d SET SCHEMA s;", [key("type", "s", "d")]],
  ];
  for (const [sql, expected] of rows) {
    assert.deepEqual(declared(sql), expected, sql);
  }
});

test("a temporary table declares nothing", () => {
  assert.deepEqual(declared("CREATE TEMPORARY TABLE t (id integer);"), []);
  assert.deepEqual(declared("CREATE TEMP TABLE t AS SELECT 1 AS x;"), []);
});

test("INHERITS, PARTITION OF, LIKE and the ALTER TABLE forms need relations", () => {
  assert.deepEqual(needed("CREATE TABLE c (x integer) INHERITS (p, s.q);"), [
    [key("relation", "public", "p"), "table public.p"],
    [key("relation", "s", "q"), "table s.q"],
  ]);
  assert.deepEqual(needed("CREATE TABLE c PARTITION OF p FOR VALUES IN (1);"), [
    [key("relation", "public", "p"), "table public.p"],
  ]);
  assert.deepEqual(needed("CREATE TABLE c (LIKE s.src INCLUDING ALL);"), [
    [key("relation", "s", "src"), "relation s.src"],
  ]);
  assert.deepEqual(needed("ALTER TABLE c ADD COLUMN y integer;"), [
    [key("relation", "public", "c"), "table public.c"],
  ]);
  assert.deepEqual(needed("ALTER TABLE c INHERIT p;"), [
    [key("relation", "public", "c"), "table public.c"],
    [key("relation", "public", "p"), "table public.p"],
  ]);
  assert.deepEqual(needed("ALTER TABLE c ATTACH PARTITION p FOR VALUES IN (1);"), [
    [key("relation", "public", "c"), "table public.c"],
    [key("relation", "public", "p"), "table public.p"],
  ]);
  assert.deepEqual(needed("ALTER INDEX i ATTACH PARTITION j;"), [
    [key("relation", "public", "i"), "index public.i"],
    [key("relation", "public", "j"), "index public.j"],
  ]);
});

test("typed tables and user type names need types", () => {
  assert.deepEqual(needed("CREATE TABLE t OF s.shape;"), [
    [key("type", "s", "shape"), "type s.shape"],
  ]);
  assert.deepEqual(needed("ALTER TABLE t OF shape;"), [
    [key("relation", "public", "t"), "table public.t"],
    [key("type", "public", "shape"), "type public.shape"],
  ]);
  assert.deepEqual(needed("CREATE TABLE t (id integer, m mood, n s.mood[]);"), [
    [key("type", "public", "mood"), "type public.mood"],
    [key("type", "s", "mood"), "type s.mood"],
  ]);
  assert.deepEqual(needed("ALTER TABLE t ADD COLUMN m mood;"), [
    [key("type", "public", "mood"), "type public.mood"],
    [key("relation", "public", "t"), "table public.t"],
  ]);
  assert.deepEqual(needed("CREATE DOMAIN d AS mood;"), [
    [key("type", "public", "mood"), "type public.mood"],
  ]);
});

test("a built-in type gives no key", () => {
  assert.deepEqual(needed("CREATE TABLE t (id integer, name text, at timestamptz);"), []);
});

test("qualified and unqualified names give the same key", () => {
  assert.deepEqual(needed("CREATE TABLE c (x integer) INHERITS (p);"), [
    ...needed("CREATE TABLE c (x integer) INHERITS (public.p);"),
  ]);
  assert.deepEqual(
    declared("CREATE TABLE a (id integer);"),
    declared("CREATE TABLE public.a (id integer);"),
  );
});

test("names that differ in case once quoted give different keys", () => {
  assert.deepEqual(declared('CREATE TABLE "A" (id integer);'), [key("relation", "public", "A")]);
  assert.deepEqual(declared("CREATE TABLE A (id integer);"), [key("relation", "public", "a")]);
  assert.notDeepEqual(
    declared('CREATE TABLE "A" (id integer);'),
    declared("CREATE TABLE a (id integer);"),
  );
});

test("a declaration outside public needs its schema", () => {
  assert.deepEqual(needed("CREATE TABLE s.a (id integer);"), [[schemaKey("s"), "schema s"]]);
  assert.deepEqual(needed("CREATE TYPE s.t AS ENUM ('a');"), [[schemaKey("s"), "schema s"]]);
  assert.deepEqual(needed("ALTER TABLE a SET SCHEMA s;").slice(1), [[schemaKey("s"), "schema s"]]);
  assert.deepEqual(needed("CREATE TABLE public.a (id integer);"), []);
});

test("a need that an earlier statement of the document declares is left out", () => {
  assert.deepEqual(
    needed(
      "CREATE SCHEMA s; CREATE TYPE s.mood AS ENUM ('a'); CREATE TABLE s.p (m s.mood); CREATE TABLE s.c () INHERITS (s.p);",
    ),
    [],
  );
  // Declared by a later statement, the need stays.
  assert.deepEqual(needed("CREATE TABLE c () INHERITS (p); CREATE TABLE p (id integer);"), [
    [key("relation", "public", "p"), "table public.p"],
  ]);
  // A rename declares the new name for the statements after it.
  assert.deepEqual(needed("ALTER TABLE a RENAME TO b; ALTER TABLE b ADD COLUMN y integer;"), [
    [key("relation", "public", "a"), "table public.a"],
  ]);
});

test("the statement index is the position in the document", () => {
  const found = dependencies("CREATE TABLE a (id integer); CREATE TABLE c () INHERITS (p);");
  assert.deepEqual(
    found.needs.map((item) => item.statement),
    [1],
  );
});

test("orderSchemaDocuments moves the parent before its child", () => {
  const child = parse("CREATE TABLE child () INHERITS (parent);");
  const parent = parse("CREATE TABLE parent (id integer);");
  const order = orderSchemaDocuments(dialect, [child, parent]);
  assert.ok(Result.isSuccess(order));
  assert.deepEqual(order.success, [1, 0]);
});

test("CREATE SCHEMA declares its schema and the relations of its elements", () => {
  assert.deepEqual(
    declared("CREATE SCHEMA s CREATE TABLE t (a int) CREATE VIEW v AS SELECT a FROM t;"),
    [schemaKey("s"), key("relation", "s", "t"), key("relation", "s", "v")],
  );
  assert.deepEqual(
    needed("CREATE SCHEMA s CREATE TABLE t (a int) CREATE VIEW v AS SELECT a FROM t;"),
    [],
  );
});

test("CREATE SCHEMA elements need their inheritance parents", () => {
  assert.deepEqual(needed("CREATE SCHEMA s CREATE TABLE c () INHERITS (public.p);"), [
    [key("relation", "public", "p"), "table public.p"],
  ]);
});

test("ALTER SCHEMA RENAME needs the old schema and declares the new one", () => {
  assert.deepEqual(needed("ALTER SCHEMA a RENAME TO b;"), [[schemaKey("a"), "schema a"]]);
  assert.deepEqual(declared("ALTER SCHEMA a RENAME TO b;"), [schemaKey("b")]);
});

test("a schema created with its element is ordered before a document altering the element", () => {
  const altering = parse("ALTER TABLE s.t ADD COLUMN b int;");
  const creating = parse("CREATE SCHEMA s CREATE TABLE t (a int);");
  const order = orderSchemaDocuments(dialect, [altering, creating]);
  assert.ok(Result.isSuccess(order));
  assert.deepEqual(order.success, [1, 0]);
});

test("a class and a family need the operators and sort families their members name", () => {
  assert.deepEqual(
    needed(
      "CREATE OPERATOR CLASS c FOR TYPE point USING gist AS OPERATOR 15 <-> (point, point) FOR ORDER BY sort;",
    ).map(([item, text]) => [item.kind, text]),
    [
      ["operator", "operator <->"],
      ["operatorFamily", "operator family sort"],
    ],
  );
  assert.deepEqual(
    needed("ALTER OPERATOR FAMILY f USING btree ADD OPERATOR 1 s.<<< (int, int);").map(
      ([item, text]) => [item.kind, text],
    ),
    [
      ["schema", "schema s"],
      ["operator", "operator <<<"],
      ["operatorFamily", "operator family f"],
    ],
  );
});
