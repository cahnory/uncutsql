// ADR 0057 Decision 4: every built-in column type, pseudo-types refused as column types, and `%TYPE`
// in function parameter and result types, in replay and in the model.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseColumn, DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema, schema, toDatabaseSchema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);

const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));
const attempt = (sql: string) => Effect.runSync(Effect.result(toDatabaseSchema(parse(sql))));
const convert = (sql: string): DatabaseSchema => {
  const result = attempt(sql);
  assert.ok(Result.isSuccess(result), `${sql} maps to a model`);
  return result.success;
};
const diagnostics = (sql: string) => {
  const result = attempt(sql);
  assert.ok(Result.isFailure(result), `${sql} does not map to a model`);
  return result.failure.diagnostics.map(({ code, message }) => ({ code, message }));
};
const columns = (sql: string): readonly DatabaseColumn[] => convert(sql).tables[0]!.columns;
const dataType = (sql: string) => columns(`CREATE TABLE t (c ${sql});`)[0]!.dataType;

test("every column type family replays to its format_type model value", () => {
  for (const [source, expected] of [
    ["numeric(2, -3)", { modifiers: [2, -3], name: "numeric" }],
    ["dec(10, 2)", { modifiers: [10, 2], name: "numeric" }],
    ["char varying(10)", { modifiers: [10], name: "character varying" }],
    ["national character(10)", { modifiers: [10], name: "character" }],
    ["nchar", { modifiers: [1], name: "character" }],
    ["bpchar", { name: "bpchar" }],
    ['"char"', { name: '"char"' }],
    ["name", { name: "name" }],
    ["money", { name: "money" }],
    ["bit", { modifiers: [1], name: "bit" }],
    ["bit(8)", { modifiers: [8], name: "bit" }],
    ["pg_catalog.bit", { name: '"bit"' }],
    ["bit varying", { name: "bit varying" }],
    ["varbit(8)", { modifiers: [8], name: "bit varying" }],
    ["interval year to month", { modifiers: [6, 65535], name: "interval" }],
    ["interval day to second(3)", { modifiers: [7176, 3], name: "interval" }],
    ["point", { name: "point" }],
    ["inet", { name: "inet" }],
    ["jsonpath", { name: "jsonpath" }],
    ["regclass", { name: "regclass" }],
    ["pg_lsn", { name: "pg_lsn" }],
    ["pg_class", { name: "pg_class" }],
    ["pg_catalog.int4", { name: "integer" }],
    ['"int8"', { name: "bigint" }],
    ["_int4", { dimensions: 1, name: "integer" }],
    ["inet[]", { dimensions: 1, name: "inet" }],
  ] as const) {
    assert.deepEqual(dataType(source), expected, source);
  }
});

test("a column type is written back as format_type names it, and reads as the same model", () => {
  const model = convert(
    "CREATE TABLE t (a interval day to second(3), b bit varying(8)[], c numeric(2, -3), d xid8, e pg_catalog.bit);",
  );
  const written = Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(JSON.parse(JSON.stringify(model))), schemaDocument.encode),
  );
  assert.deepEqual(convert(written), model);
  assert.match(written, /INTERVAL DAY TO SECOND\(3\)/);
  assert.match(written, /pg_catalog\.bit/);
});

test("a pseudo-type column is refused with PostgreSQL's message", () => {
  for (const [source, label] of [
    ["record", "record"],
    ["record[]", "record[]"],
    ["cstring", "cstring"],
    ["internal", "internal"],
    ["anyelement", "anyelement"],
    ["void", "void"],
    ["unknown", "unknown"],
    ['"any"', '"any"'],
    ["pg_catalog.trigger", "trigger"],
  ] as const) {
    assert.deepEqual(
      diagnostics(`CREATE TABLE t (c ${source});`).map(({ code, message }) => [code, message]),
      [["InvalidDataType", `column "c" has pseudo-type ${label}`]],
      source,
    );
  }
  assert.deepEqual(
    diagnostics("CREATE TABLE t (a integer); ALTER TABLE t ADD COLUMN b record;").map(
      ({ code, message }) => [code, message],
    ),
    [["InvalidDataType", 'column "b" has pseudo-type record']],
  );
  assert.deepEqual(
    diagnostics("CREATE TABLE t (a integer); ALTER TABLE t ALTER COLUMN a TYPE cstring;").map(
      ({ code, message }) => [code, message],
    ),
    [["InvalidDataType", 'column "a" has pseudo-type cstring']],
  );
});

test("a pseudo-type stays valid as a cast target", () => {
  const view = (target: string) =>
    `CREATE TABLE t (a integer); CREATE VIEW v AS SELECT a::${target} AS b FROM t;`;
  for (const target of ["record", "cstring", "anyelement", '"any"', "text"]) {
    assert.doesNotThrow(() => parse(view(target)), target);
  }
});

test("modifiers are checked as PostgreSQL checks them (22023)", () => {
  for (const [source, message] of [
    ["numeric(5, -1001)", "NUMERIC scale -1001 must be between -1000 and 1000"],
    ["numeric(0)", "NUMERIC precision 0 must be between 1 and 1000"],
    ["bit(0)", "length for type bit must be at least 1"],
    ["bit(83886081)", "length for type bit cannot exceed 83886080"],
    ["varbit(0)", "length for type varbit must be at least 1"],
    ["interval second(7)", "precision for type interval must be between 0 and 6"],
  ] as const) {
    assert.deepEqual(
      diagnostics(`CREATE TABLE t (c ${source});`).map(({ code, message: text }) => [code, text]),
      [["InvalidDataType", `Column c: ${message}`]],
      source,
    );
  }
});

const functionOf = (sql: string) => convert(sql).functions![0]!;
const table = "CREATE TABLE t (a integer, b text[], c varchar(10), d interval day to second(3));";

test("%TYPE in a parameter or result type resolves to the column's type at the statement", () => {
  const fn = functionOf(
    `${table} CREATE FUNCTION f(x t.a%TYPE, y public.t.b%TYPE, z t.c%TYPE, w t.d%TYPE) RETURNS t.c%TYPE LANGUAGE sql AS 'SELECT 1';`,
  );
  assert.deepEqual(fn.definition["arguments"], [
    { name: "x", type: { name: "integer" } },
    { name: "y", type: { dimensions: 1, name: "text" } },
    { name: "z", type: { name: "character varying" } },
    { name: "w", type: { name: "interval" } },
  ]);
  assert.deepEqual(fn.definition["returns"], { type: { name: "character varying" } });
  assert.deepEqual(fn.signature, [
    { name: "integer" },
    { dimensions: 1, name: "text" },
    { name: "character varying" },
    { name: "interval" },
  ]);
});

test("%TYPE in SETOF and RETURNS TABLE, and of an enum column", () => {
  const fn = functionOf(
    `${table} CREATE FUNCTION f() RETURNS SETOF t.a%TYPE LANGUAGE sql AS 'SELECT 1';`,
  );
  assert.deepEqual(fn.definition["returns"], { setOf: true, type: { name: "integer" } });
  const rows = functionOf(
    `${table} CREATE FUNCTION f() RETURNS TABLE (x t.a%TYPE, y t.b%TYPE) LANGUAGE sql AS 'SELECT 1, NULL';`,
  );
  assert.deepEqual(rows.definition["returns"], {
    table: [
      { name: "x", type: { name: "integer" } },
      { name: "y", type: { dimensions: 1, name: "text" } },
    ],
  });
  const mood = functionOf(
    "CREATE TYPE mood AS ENUM ('a'); CREATE TABLE t (m mood); CREATE FUNCTION f(x t.m%TYPE) RETURNS integer LANGUAGE sql AS 'SELECT 1';",
  );
  assert.deepEqual(mood.signature, [{ kind: "enum", name: "mood", schema: "public" }]);
});

test("%TYPE reads the column as it is at the statement", () => {
  const fn = functionOf(
    "CREATE TABLE t (a integer); CREATE FUNCTION f(x t.a%TYPE) RETURNS integer LANGUAGE sql AS 'SELECT 1'; ALTER TABLE t ALTER COLUMN a TYPE bigint;",
  );
  assert.deepEqual(fn.signature, [{ name: "integer" }]);
});

test("%TYPE of a missing table or column is refused with PostgreSQL's errors", () => {
  assert.deepEqual(
    diagnostics("CREATE FUNCTION f(x nope.a%TYPE) RETURNS integer LANGUAGE sql AS 'SELECT 1';").map(
      ({ code, message }) => [code, message],
    ),
    [["UndeclaredTable", 'Function public.f: relation "nope" does not exist']],
  );
  assert.deepEqual(
    diagnostics(
      "CREATE TABLE t (a integer); CREATE FUNCTION f(x t.nope%TYPE) RETURNS integer LANGUAGE sql AS 'SELECT 1';",
    ).map(({ code, message }) => [code, message]),
    [["UndeclaredColumn", 'Function public.f: column "nope" of relation "t" does not exist']],
  );
  assert.deepEqual(
    diagnostics("CREATE FUNCTION f(x s.t.a%TYPE) RETURNS integer LANGUAGE sql AS 'SELECT 1';").map(
      ({ code }) => code,
    ),
    ["UndeclaredTable"],
  );
});

test("%TYPE round trips as written in the AST", () => {
  const sql =
    "CREATE FUNCTION f(x public.t.a%TYPE, y t.b%TYPE) RETURNS SETOF t.c%TYPE LANGUAGE sql AS 'SELECT 1'";
  const once = Effect.runSync(schemaDocument.encode(parse(sql)));
  assert.match(once, /f\(x public\.t\.a%TYPE, y t\.b%TYPE\) RETURNS SETOF t\.c%TYPE/);
  assert.equal(Effect.runSync(schemaDocument.encode(parse(once))), once);
});
