// ADR 0057 Settled question 1: SQL-standard `RETURN expression` bodies and VARIADIC parameters.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema, schema, toDatabaseSchema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);

const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));
const convert = (sql: string): DatabaseSchema => Effect.runSync(toDatabaseSchema(parse(sql)));
const codes = (sql: string): string[] => {
  const result = Effect.runSync(Effect.result(toDatabaseSchema(parse(sql))));
  assert.ok(Result.isFailure(result), `${sql} maps to a model`);
  return result.failure.diagnostics.map((item) => item.code);
};
const messages = (sql: string): string[] => {
  const result = Effect.runSync(Effect.result(toDatabaseSchema(parse(sql))));
  assert.ok(Result.isFailure(result));
  return result.failure.diagnostics.map((item) => item.message);
};
const write = (model: DatabaseSchema): string =>
  Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(JSON.parse(JSON.stringify(model))), schemaDocument.encode),
  );
const roundTrip = (sql: string): string => Effect.runSync(schemaDocument.encode(parse(sql)));

const setup = `CREATE TYPE ex_c AS (a int, b text);
CREATE TABLE ex_s (i int, k int);
CREATE FUNCTION ex_f(a int, b int DEFAULT 0) RETURNS int LANGUAGE sql RETURN a + b;
CREATE FUNCTION ex_fv(VARIADIC v int[]) RETURNS int LANGUAGE sql RETURN cardinality(v);
CREATE FUNCTION ex_fc() RETURNS ex_c LANGUAGE sql RETURN ROW(1, 'a')::ex_c;`;

test("the shared expression setup replays and the bodies are typed", () => {
  const model = convert(setup);
  const byName = new Map(model.functions!.map((fn) => [fn.name, fn]));
  assert.deepEqual(byName.get("ex_f")!.definition["returnBodyType"], { name: "integer" });
  assert.deepEqual(byName.get("ex_fc")!.definition["returnBodyType"], {
    kind: "composite",
    name: "ex_c",
    schema: "public",
  });
  assert.equal(byName.get("ex_f")!.definition["body"], undefined);
  assert.deepEqual(byName.get("ex_fv")!.definition["arguments"], [
    { mode: "variadic", name: "v", type: { dimensions: 1, name: "integer" } },
  ]);
});

test("RETURN bodies round-trip and generate canonically", () => {
  const sql = "CREATE FUNCTION f(a INTEGER) RETURNS INTEGER LANGUAGE sql RETURN a + 1;";
  assert.equal(roundTrip(sql).trim(), sql);
  assert.match(
    write(convert(setup)),
    /CREATE FUNCTION public\.ex_f\(.*\) RETURNS INTEGER LANGUAGE sql RETURN a \+ b/,
  );
  assert.match(write(convert(setup)), /VARIADIC v INTEGER\[\]/);
  assert.equal(write(convert(write(convert(setup)))), write(convert(setup)));
});

test("a VARIADIC parameter must be last and an array", () => {
  assert.deepEqual(
    codes("CREATE FUNCTION f(VARIADIC v int[], b int) RETURNS int LANGUAGE sql RETURN 1;"),
    ["IncompatibleChange"],
  );
  assert.deepEqual(
    messages("CREATE FUNCTION f(VARIADIC v int) RETURNS int LANGUAGE sql RETURN 1;"),
    ["Function public.f: VARIADIC parameter must be an array"],
  );
});

test("a RETURN body names parameters, relations and functions that exist", () => {
  assert.deepEqual(codes("CREATE FUNCTION f(a int) RETURNS int LANGUAGE sql RETURN b;"), [
    "UndeclaredColumn",
  ]);
  assert.deepEqual(codes("CREATE FUNCTION f() RETURNS int LANGUAGE sql RETURN g();"), [
    "UndeclaredFunction",
  ]);
  assert.deepEqual(
    codes("CREATE FUNCTION f() RETURNS int LANGUAGE sql RETURN (SELECT count(*) FROM nope);"),
    ["UndeclaredTable"],
  );
});

test("calls to a variadic function take any number of trailing arguments", () => {
  const sql = `${setup}
CREATE VIEW v AS SELECT ex_fv(1) AS b, ex_fv(1, 2, 3) AS c;`;
  assert.equal(convert(sql).views!.length, 1);
  // PostgreSQL 18 needs at least one argument for the variadic parameter: `ex_fv()` does not exist.
  assert.deepEqual(codes(`${setup}\nCREATE VIEW v AS SELECT ex_fv() AS a;`), [
    "UndeclaredFunction",
  ]);
});

test("objects a body reads are dependents", () => {
  const body = `${setup}
CREATE FUNCTION g() RETURNS bigint LANGUAGE sql RETURN (SELECT count(*) FROM ex_s);
CREATE FUNCTION h() RETURNS int LANGUAGE sql RETURN ex_f(1, 2);`;
  assert.deepEqual(codes(`${body}\nDROP TABLE ex_s;`), ["DependentObject"]);
  assert.deepEqual(codes(`${body}\nDROP FUNCTION ex_f(int, int) RESTRICT;`), ["DependentObject"]);
  assert.deepEqual(codes(`${body}\nDROP TYPE ex_c;`), ["DependentObject"]);
  const cascaded = convert(`${body}\nDROP TABLE ex_s CASCADE;`);
  assert.deepEqual(cascaded.functions!.map((fn) => fn.name).sort(), [
    "ex_f",
    "ex_fc",
    "ex_fv",
    "h",
  ]);
  assert.deepEqual(
    convert(`${body}\nDROP TYPE ex_c CASCADE;`)
      .functions!.map((fn) => fn.name)
      .sort(),
    ["ex_f", "ex_fv", "g", "h"],
  );
});

const reader = `CREATE TABLE t (a int, b int);
CREATE FUNCTION f() RETURNS bigint LANGUAGE sql RETURN (SELECT max(a) FROM t);
CREATE FUNCTION g() RETURNS bigint LANGUAGE sql RETURN f();
CREATE FUNCTION n() RETURNS bigint LANGUAGE sql RETURN (SELECT count(*) FROM t);`;

const bodyOf = (sql: string, name: string) =>
  JSON.stringify(convert(sql).functions!.find((fn) => fn.name === name)!.definition["returnBody"]);

test("renames and moves rewrite the bodies that read the table", () => {
  const renamed = bodyOf(`${reader}\nALTER TABLE t RENAME TO u;`, "f");
  assert.ok(renamed.includes('"u"') && !renamed.includes('"t"'), renamed);
  const column = bodyOf(`${reader}\nALTER TABLE t RENAME COLUMN a TO z;`, "f");
  assert.ok(column.includes('"z"') && !column.includes('"a"'), column);
  const moved = bodyOf(`CREATE SCHEMA s;\n${reader}\nALTER TABLE t SET SCHEMA s;`, "f");
  assert.ok(moved.includes('"s"'), moved);
  assert.ok(
    bodyOf(`${reader}\nALTER TABLE t RENAME TO u;`, "n").includes('"u"'),
    "a body that reads the table without a column follows it",
  );
});

test("DROP COLUMN and ALTER COLUMN TYPE see the functions that read the column", () => {
  const dropped = `${reader}\nALTER TABLE t DROP COLUMN a`;
  assert.deepEqual(codes(`${dropped};`), ["DependentObject"]);
  assert.deepEqual(messages(`${dropped};`), [
    "ALTER TABLE public.t DROP COLUMN a: function public.f depends on column a",
  ]);
  assert.deepEqual(
    convert(`${dropped} CASCADE;`)
      .functions!.map((fn) => fn.name)
      .sort(),
    ["n"],
  );
  assert.deepEqual(
    convert(`${reader}\nALTER TABLE t DROP COLUMN b;`)
      .functions!.map((fn) => fn.name)
      .sort(),
    ["f", "g", "n"],
  );
  assert.deepEqual(codes(`${reader}\nALTER TABLE t ALTER COLUMN a TYPE bigint;`), [
    "DependentObject",
  ]);
});

test("BEGIN ATOMIC stays refused and RETURN needs LANGUAGE sql", () => {
  assert.throws(() =>
    parse("CREATE FUNCTION f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; END;"),
  );
  assert.throws(() => parse("CREATE FUNCTION f() RETURNS int LANGUAGE plpgsql RETURN 1;"));
  assert.throws(() =>
    parse("CREATE FUNCTION f() RETURNS int LANGUAGE sql AS 'SELECT 1' RETURN 1;"),
  );
});
