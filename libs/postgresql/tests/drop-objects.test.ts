// `DROP INDEX`, `DROP [MATERIALIZED] VIEW` and `DROP TRIGGER` (ADR 0036 slice S5-2): round trips,
// application in source order and each precondition failure with its statement.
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

test("the DROP forms round-trip", () => {
  const source = [
    "DROP INDEX i",
    "DROP INDEX CONCURRENTLY s.i",
    "DROP VIEW v",
    'DROP VIEW s."V"',
    "DROP MATERIALIZED VIEW s.m",
    "DROP TRIGGER x ON t",
    'DROP TRIGGER "X" ON s.t',
  ]
    .map((statement) => `${statement};`)
    .join("\n");
  const ast = parse(source);
  const written = Effect.runSync(dialect.format(ast));
  assert.equal(written, source);
  assert.deepEqual(parse(written), ast);
});

test("forms that are not read end with 'is not supported yet'", () => {
  for (const source of [
    "DROP INDEX IF EXISTS i",
    "DROP INDEX i, j",
    "DROP INDEX i CASCADE",
    "DROP VIEW IF EXISTS v",
    "DROP VIEW v, w",
    "DROP MATERIALIZED VIEW v RESTRICT",
    "DROP TRIGGER IF EXISTS x ON t",
    "DROP TRIGGER x ON t CASCADE",
    "DROP MATERIALIZED TABLE t",
  ]) {
    const result = Effect.runSync(Effect.result(dialect.parse(source)));
    assert.ok(Result.isFailure(result), source);
    assert.match(String(result.failure), /is not supported yet/, source);
  }
});

const setup = [
  "CREATE TABLE p (id integer PRIMARY KEY, code text, ref integer)",
  "CREATE UNIQUE INDEX p_code ON p (code)",
  "CREATE TABLE c (code text REFERENCES p (code))",
  "CREATE VIEW v AS SELECT id FROM p",
  "CREATE VIEW w AS SELECT id FROM v",
  "CREATE MATERIALIZED VIEW m AS SELECT 1 AS a",
  "CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS ''",
  "CREATE TRIGGER x BEFORE INSERT ON p FOR EACH ROW EXECUTE FUNCTION f()",
]
  .map((statement) => `${statement};\n`)
  .join("");

test("each precondition failure has its code, statement and message", () => {
  const cases: readonly (readonly [string, string, RegExp])[] = [
    ["DROP INDEX nope", "UndeclaredIndex", /^DROP INDEX public\.nope: index public\.nope is not/],
    ["DROP INDEX p", "WrongObjectKind", /public\.p is a table, not an index/],
    ["DROP INDEX v", "WrongObjectKind", /public\.v is a view, not an index/],
    ["DROP INDEX p_pkey", "DependentObject", /constraint p_pkey of table public\.p depends/],
    ["DROP INDEX p_code", "DependentObject", /constraint c_code_fkey of table public\.c depends/],
    ["DROP VIEW nope", "UndeclaredView", /^DROP VIEW public\.nope: view public\.nope is not/],
    ["DROP VIEW p", "WrongObjectKind", /public\.p is a table, not a view/],
    ["DROP VIEW m", "WrongObjectKind", /public\.m is a materialized view, not a view/],
    ["DROP MATERIALIZED VIEW w", "WrongObjectKind", /public\.w is a view, not a materialized/],
    ["DROP MATERIALIZED VIEW nope", "UndeclaredView", /^DROP MATERIALIZED VIEW public\.nope:/],
    ["DROP VIEW v", "DependentObject", /view public\.w depends on view public\.v/],
    ["DROP TRIGGER nope ON p", "UndeclaredTrigger", /^DROP TRIGGER nope ON public\.p:/],
    ["DROP TRIGGER x ON c", "UndeclaredTrigger", /public\.c has no trigger x/],
    ["DROP TRIGGER x ON nope", "UndeclaredTable", /table public\.nope is not declared/],
    ["DROP TRIGGER x ON p_code", "WrongObjectKind", /public\.p_code is an index/],
  ];
  for (const [source, code, message] of cases) {
    const found = diagnosticsOf(`${setup}${source}`);
    assert.deepEqual(
      found.map((item) => [item.code, item.statement]),
      [[code, 8]],
      source,
    );
    assert.match(found[0]!.message, message, source);
  }
});

test("one missing object gives one diagnostic", () => {
  assert.deepEqual(
    diagnosticsOf("DROP VIEW v;\nDROP VIEW v;\nDROP INDEX i;\nDROP INDEX i").map(
      (item) => item.statement,
    ),
    [0, 2],
  );
});

test("dropped objects go with their triggers and comments, and free their names", () => {
  equal(
    `${setup}COMMENT ON INDEX p_code IS 'i';
COMMENT ON VIEW w IS 'w';
COMMENT ON COLUMN w.id IS 'c';
CREATE TRIGGER y INSTEAD OF INSERT ON w FOR EACH ROW EXECUTE FUNCTION f();
COMMENT ON TRIGGER y ON w IS 'y';
COMMENT ON TRIGGER x ON p IS 'x';
DROP TRIGGER x ON p;
DROP VIEW w;
DROP VIEW v;
DROP MATERIALIZED VIEW m;
DROP TABLE c;
DROP INDEX p_code;
CREATE INDEX p_code ON p (ref);
CREATE VIEW w AS SELECT 1 AS id;
CREATE TRIGGER x BEFORE INSERT ON p FOR EACH ROW EXECUTE FUNCTION f()`,
    `CREATE TABLE p (id integer PRIMARY KEY, code text, ref integer);
CREATE INDEX p_code ON p (ref);
CREATE VIEW w AS SELECT 1 AS id;
CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS '';
CREATE TRIGGER x BEFORE INSERT ON p FOR EACH ROW EXECUTE FUNCTION f()`,
  );
});

test("a unique index is dropped while another key serves the foreign keys", () => {
  equal(
    `CREATE TABLE p (code text UNIQUE);
CREATE UNIQUE INDEX i ON p (code);
CREATE TABLE c (code text REFERENCES p (code));
DROP INDEX i`,
    "CREATE TABLE p (code text UNIQUE);\nCREATE TABLE c (code text REFERENCES p (code))",
  );
});

test("concurrent index steps apply like any statement", () => {
  equal(
    `CREATE TABLE t (a integer, b integer);
CREATE INDEX i ON t (a);
DROP INDEX CONCURRENTLY public.i;
CREATE INDEX CONCURRENTLY i ON public.t (b);
COMMENT ON INDEX public.i IS 'b'`,
    `CREATE TABLE t (a integer, b integer);
CREATE INDEX CONCURRENTLY i ON t (b);
COMMENT ON INDEX i IS 'b'`,
  );
});
