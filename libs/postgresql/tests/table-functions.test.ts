// ADR 0054 Decisions 3.2 and 3.3: table functions and ROWS FROM, their columns and their rows.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";

import { fromDatabaseSchema, schema, toDatabaseSchema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);
const decode = (sql: string) => Effect.runSync(Effect.result(schemaDocument.decode(sql)));
const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));
const print = (sql: string) => Effect.runSync(schemaDocument.encode(parse(sql)));

const setup = [
  "CREATE TABLE t (a integer, b text);",
  "CREATE TYPE mood AS ENUM ('ok');",
  "CREATE FUNCTION scalar(n integer) RETURNS integer LANGUAGE sql AS 'SELECT 1';",
  "CREATE FUNCTION many() RETURNS SETOF text LANGUAGE sql AS 'SELECT 1';",
  "CREATE FUNCTION pairs(n integer) RETURNS TABLE (x integer, y text) LANGUAGE sql AS 'SELECT 1';",
  "CREATE FUNCTION outs(n integer, OUT p integer, OUT integer) LANGUAGE sql AS 'SELECT 1';",
  "CREATE FUNCTION one(OUT q integer) LANGUAGE sql AS 'SELECT 1';",
  "CREATE FUNCTION loose() RETURNS SETOF record LANGUAGE sql AS 'SELECT 1';",
].join("\n");

const view = (query: string) => `${setup}\nCREATE VIEW v AS ${query};`;
/** A top-level query, whose column references are all checked. */
const query = (column: string, from: string) => `${setup}\nSELECT ${column} FROM ${from};`;
const codes = (sql: string): readonly string[] => {
  const result = Effect.runSync(Effect.result(toDatabaseSchema(parse(sql))));
  return Result.isFailure(result) ? result.failure.diagnostics.map((item) => item.code) : [];
};

test("every form parses and prints canonically", () => {
  for (const [written, canonical] of [
    ["generate_series(1, 3)", "generate_series(1, 3)"],
    ["pg_catalog.generate_series(1, 3) g", "pg_catalog.generate_series(1, 3) AS g"],
    ["left('ab', 1)", `"left"('ab', 1)`],
    ["generate_series(1, 3) g (n)", "generate_series(1, 3) AS g (n)"],
    [
      "generate_series(1, 3) WITH ORDINALITY g (n, o)",
      "generate_series(1, 3) WITH ORDINALITY AS g (n, o)",
    ],
    ["loose() r (x integer, y mood)", "loose() AS r (x INTEGER, y mood)"],
    ["loose() AS (x integer)", "loose() AS (x INTEGER)"],
    ["t, LATERAL generate_series(1, t.a) g", "t, LATERAL generate_series(1, t.a) AS g"],
    [
      "ROWS FROM (loose() AS (x integer), many()) WITH ORDINALITY r",
      "ROWS FROM (loose() AS (x INTEGER), many()) WITH ORDINALITY AS r",
    ],
    ["ROWS FROM (loose()) AS r (x integer)", "ROWS FROM (loose() AS (x INTEGER)) AS r"],
    ["LATERAL ROWS FROM (many())", "LATERAL ROWS FROM (many())"],
    ["t JOIN many() m ON TRUE", "t JOIN many() AS m ON TRUE"],
    ["(t CROSS JOIN LATERAL many())", "t CROSS JOIN LATERAL many()"],
    ["rows", "rows"],
  ]) {
    const printed = print(`SELECT * FROM ${written};`);
    assert.ok(printed.includes(`FROM ${canonical!};`), `${written}: ${printed}`);
    assert.equal(print(printed), printed);
  }
});

test("PostgreSQL's refusals of table function syntax", () => {
  for (const [from, message] of [
    ["loose() WITH ORDINALITY AS (x integer)", "WITH ORDINALITY cannot be used"],
    ["ROWS FROM (loose(), loose()) AS r (x integer)", "multiple functions"],
    ["ROWS FROM (loose() AS (x integer)) AS r (y integer)", "multiple column definition lists"],
    ["unnest(a, b) AS r (x integer)", "UNNEST() with multiple arguments"],
    ["coalesce(1, 2)", "as a table function"],
    ["generate_series(1, 2)::text", "as a table function"],
    ["ONLY many()", "without arguments"],
    ["LATERAL t", "a function call"],
    ["many() FOR UPDATE OF many", "cannot be applied to a function"],
  ]) {
    const result = decode(`SELECT * FROM ${from};`);
    assert.ok(Result.isFailure(result), from);
    assert.ok(result.failure.message.includes(message!), `${from}: ${result.failure.message}`);
  }
  assert.ok(Result.isSuccess(decode("SELECT * FROM many() FOR UPDATE;")));
});

/** Each source of columns: what resolves, and what does not. */
const sources: readonly (readonly [string, readonly string[], readonly string[]])[] = [
  ["loose() AS r (x integer, y text)", ["x", "r.y", "r"], ["z"]],
  ["scalar(1)", ["scalar", "scalar.scalar"], ["n"]],
  ["many() AS m", ["m", "m.m"], ["many"]],
  ["pairs(1) AS p", ["x", "p.y"], ["p.p"]],
  ["pairs(1) AS p (first)", ["first", "y"], ["x"]],
  ["outs(1)", ["p", "column2"], ["n"]],
  ["one() AS o", ["q"], ["o.o"]],
  ["generate_series(1, 2) AS g", ["g"], ["generate_series"]],
  ["pg_catalog.unnest(ARRAY[1])", ["unnest"], ["other"]],
  ["json_each('{}') AS j", ["key", "value"], ["j.j"]],
  ["jsonb_array_elements_text('[]')", ["value"], ["other"]],
  ["json_object_keys('{}')", ["json_object_keys"], ["other"]],
  ["loose()", ["anything"], []],
  ["json_populate_record(NULL, '{}')", ["anything"], []],
  ["generate_series(1, 2) WITH ORDINALITY", ["generate_series", "ordinality"], ["other"]],
  ["generate_series(1, 2) WITH ORDINALITY AS g (n, o)", ["n", "o"], ["ordinality"]],
  [
    "ROWS FROM (generate_series(1, 2), pairs(1), loose() AS (z integer)) WITH ORDINALITY AS r",
    ["generate_series", "r.x", "y", "z", "ordinality"],
    ["r.r"],
  ],
];

test("columns come from the definition list, the function, the built-in table or are open", () => {
  for (const [from, found, missing] of sources) {
    for (const column of found) {
      assert.deepEqual(codes(query(column, from)), [], `${column} of ${from}`);
    }
    for (const column of missing) {
      assert.deepEqual(codes(query(column, from)), ["UndeclaredColumn"], `${column} of ${from}`);
    }
  }
});

test("names, aliases and reads of table functions are checked", () => {
  assert.deepEqual(codes(view("SELECT x.a FROM t AS x, generate_series(1, x.a) AS g")), []);
  assert.deepEqual(codes(query("1", "generate_series(1, t.a), t")), ["UndeclaredColumn"]);
  assert.deepEqual(codes(view("SELECT 1 FROM many(), many()")), ["DuplicateRelation"]);
  assert.deepEqual(codes(view("SELECT 1 FROM many() AS m (a, b)")), ["IncompatibleChange"]);
  assert.deepEqual(codes(view("SELECT 1 FROM loose() AS (x integer, x text)")), [
    "DuplicateColumn",
  ]);
  assert.deepEqual(codes(view("SELECT 1 FROM missing()")), ["UndeclaredFunction"]);
  assert.deepEqual(codes(view("SELECT 1 FROM loose() AS (x nothing)")), ["UndeclaredType"]);
  assert.deepEqual(codes(`${setup}\nUPDATE t SET b = g FROM generate_series(1, t.a) AS g;`), [
    "IncompatibleChange",
  ]);
  assert.deepEqual(codes(`${setup}\nSELECT p.x, p.z FROM pairs(1) AS p;`), ["UndeclaredColumn"]);
  // A table is no function result type, so no function gives a table's columns.
  assert.deepEqual(
    codes(`${setup}\nCREATE FUNCTION f() RETURNS SETOF t LANGUAGE sql AS 'SELECT 1';`),
    ["UndeclaredType"],
  );
});

test("a view over table functions keeps its meaning in the model", () => {
  const sql = view("SELECT * FROM ROWS FROM (loose() AS (m mood), pairs(1)) WITH ORDINALITY AS r");
  const model = Effect.runSync(
    toDatabaseSchema(parse(`${sql}\nCREATE VIEW w AS SELECT m FROM v;`)),
  );
  const written = Effect.runSync(Effect.flatMap(fromDatabaseSchema(model), schemaDocument.encode));
  assert.match(
    written,
    /ROWS FROM \(public\.loose\(\) AS \(m (public\.)?mood\), public\.pairs\(1\)\) WITH ORDINALITY AS r/,
  );
  assert.deepEqual(Effect.runSync(toDatabaseSchema(parse(written))), model);
});
