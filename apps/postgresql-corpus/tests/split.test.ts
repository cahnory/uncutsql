import assert from "node:assert/strict";
import { test } from "node:test";

import { splitStatements } from "../src/split.ts";

const texts = (source: string) => splitStatements("f.sql", source).map((item) => item.text);

test("splits on top-level semicolons and keeps the last statement without one", () => {
  assert.deepEqual(texts("CREATE TABLE a (x int);\n\nCREATE TABLE b (y int)\n"), [
    "CREATE TABLE a (x int);",
    "CREATE TABLE b (y int)",
  ]);
});

test("skips semicolons in dollar-quoted bodies, with and without tags", () => {
  const source = [
    "CREATE FUNCTION f() RETURNS int AS $$ SELECT 1; $$ LANGUAGE sql;",
    "CREATE FUNCTION g() RETURNS int AS $body$ BEGIN RETURN $$;$$; END; $body$ LANGUAGE plpgsql;",
    "SELECT $1;",
  ].join("\n");
  assert.deepEqual(texts(source), source.split("\n"));
});

test("skips semicolons in nested block comments and line comments", () => {
  assert.deepEqual(texts("/* a; /* b; */ c; */ SELECT 1; -- d;\nSELECT 2;"), [
    "SELECT 1;",
    "SELECT 2;",
  ]);
  assert.deepEqual(texts("SELECT /* x; /* y; */ z; */ 1;"), ["SELECT /* x; /* y; */ z; */ 1;"]);
});

test("skips semicolons in strings, escape strings and quoted identifiers", () => {
  const source = [
    "SELECT 'a;''b;';",
    "SELECT E'c\\';d';",
    'CREATE TABLE "x;""y" (id int);',
    "SELECT name'z;';",
  ].join("\n");
  assert.deepEqual(texts(source), source.split("\n"));
});

test("turns psql meta-command lines into pseudo-statements", () => {
  const statements = splitStatements(
    "dump.sql",
    "\\restrict abc\nSET x = 1;\n  \\connect db  \nSELECT 1;\n",
  );
  assert.deepEqual(
    statements.map(({ kind, text }) => [kind, text]),
    [
      ["meta", "\\restrict abc"],
      ["sql", "SET x = 1;"],
      ["meta", "\\connect db"],
      ["sql", "SELECT 1;"],
    ],
  );
});

test("records file, line and column of each statement's first significant character", () => {
  const statements = splitStatements("dir/f.sql", "-- header\n  SELECT 1; SELECT\n2;\n/* c */ \\q");
  assert.deepEqual(
    statements.map(({ column, file, line }) => [file, line, column]),
    [
      ["dir/f.sql", 2, 3],
      ["dir/f.sql", 2, 13],
      ["dir/f.sql", 4, 9],
    ],
  );
});
