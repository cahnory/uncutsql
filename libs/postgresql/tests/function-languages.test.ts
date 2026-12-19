// ADR 0061 Decisions 7.4 and 7.5: function languages and pseudo-types. The engine's messages for
// the same statements are checked in `native/function-languages.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema, SchemaDiffError } from "@uncutsql/core";

import { fromDatabaseSchema, schema, toDatabaseSchema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);
const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));
const format = (sql: string) => Effect.runSync(schemaDocument.encode(parse(sql)));
const model = (sql: string): DatabaseSchema => Effect.runSync(toDatabaseSchema(parse(sql)));
const write = (value: DatabaseSchema): string =>
  Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(value), (statements) => schemaDocument.encode(statements)),
  );

/** The diagnostics of `sql`, as `[code, message]`. */
const refusals = (sql: string): readonly (readonly [string, string])[] => {
  const result = Effect.runSync(Effect.result(toDatabaseSchema(parse(sql))));
  assert.ok(Result.isFailure(result), `${sql} is refused`);
  return (result.failure as SchemaDiffError).diagnostics.map((item) => [item.code, item.message]);
};

const definition = (sql: string) => model(sql).functions![0]!.definition;

test("every language name parses and is written back", () => {
  for (const source of [
    "CREATE FUNCTION f() RETURNS INTEGER LANGUAGE internal AS 'int4abs'",
    "CREATE FUNCTION f() RETURNS INTEGER LANGUAGE c AS 'obj', 'sym'",
    "CREATE FUNCTION f() RETURNS INTEGER LANGUAGE plpython3u AS 'x'",
    "CREATE FUNCTION f() RETURNS INTEGER LANGUAGE 'plperl' AS 'x'",
  ]) {
    assert.equal(format(source), `${source};`);
  }
  assert.equal(
    format("CREATE FUNCTION f() RETURNS INTEGER LANGUAGE c AS $$obj$$, $$sym$$"),
    "CREATE FUNCTION f() RETURNS INTEGER LANGUAGE c AS $$obj$$, $$sym$$;",
  );
});

test("two AS strings are the C form only", () => {
  assert.throws(() => parse("CREATE FUNCTION f() RETURNS int LANGUAGE sql AS 'a', 'b'"));
  assert.throws(() => parse("CREATE FUNCTION f() RETURNS int LANGUAGE internal AS 'a', 'b'"));
});

test("the C form keeps both strings, other languages are recorded as written", () => {
  const c = definition("CREATE FUNCTION f() RETURNS int LANGUAGE c AS '$libdir/x', 'sym'");
  assert.equal(c["language"], "c");
  assert.equal(c["body"], "$libdir/x");
  assert.equal(c["linkSymbol"], "sym");
  assert.equal(
    definition("CREATE FUNCTION f() RETURNS int LANGUAGE c AS 'x'")["linkSymbol"],
    undefined,
  );
  assert.equal(
    definition("CREATE FUNCTION f() RETURNS int LANGUAGE c AS 'x', 'f'")["linkSymbol"],
    undefined,
  );
  assert.equal(
    definition("CREATE FUNCTION f() RETURNS int LANGUAGE c AS 'x', 'g'")["linkSymbol"],
    "g",
  );
  assert.equal(
    definition(
      "CREATE EXTENSION plpython3u; CREATE FUNCTION f() RETURNS int LANGUAGE plpython3u AS 'x'",
    )["language"],
    "plpython3u",
  );
  assert.equal(
    definition(
      "DECLARE EXTERNAL EXTENSION unlisted SCHEMA ext; CREATE FUNCTION f() RETURNS int LANGUAGE 'PlPerl' AS 'x'",
    )["language"],
    "PlPerl",
  );
});

test("LANGUAGE internal names a C function of the built-in catalog", () => {
  assert.equal(
    definition("CREATE FUNCTION f(int) RETURNS int LANGUAGE internal AS 'int4abs'")["body"],
    "int4abs",
  );
  // `pg_proc.prosrc`, which is not `proname`.
  assert.deepEqual(
    refusals("CREATE FUNCTION f() RETURNS bigint LANGUAGE internal WINDOW AS 'nosuch'"),
    [["UndeclaredFunction", 'Function public.f: there is no built-in function named "nosuch"']],
  );
  assert.equal(
    refusals("CREATE FUNCTION f(int) RETURNS int LANGUAGE internal AS 'abs'")[0]![0],
    "UndeclaredFunction",
  );
  assert.doesNotThrow(() =>
    model("CREATE FUNCTION f() RETURNS bigint LANGUAGE internal WINDOW AS 'window_row_number'"),
  );
});

test("the default cost is 1 for c and internal, else 100, and is absent at the default", () => {
  const cost = (language: string, options = "") =>
    definition(
      `CREATE FUNCTION f(int) RETURNS int ${options} LANGUAGE ${language} AS '${language === "internal" ? "int4abs" : "x"}'`,
    )["cost"];
  assert.equal(cost("sql"), undefined);
  assert.equal(cost("sql", "COST 100"), undefined);
  assert.equal(cost("sql", "COST 1"), "1");
  assert.equal(cost("internal"), undefined);
  assert.equal(cost("internal", "COST 1"), undefined);
  assert.equal(cost("internal", "COST 100"), "100");
  assert.equal(cost("c", "COST 1.0"), undefined);
  assert.equal(cost("c", "COST 7"), "7");
});

test("a language, a link symbol and a cost are written back", () => {
  for (const source of [
    "CREATE FUNCTION f() RETURNS int LANGUAGE c AS 'x', 'y'",
    "CREATE FUNCTION f(int) RETURNS int LANGUAGE internal COST 100 AS 'int4abs'",
    "CREATE EXTENSION plpython3u; CREATE FUNCTION f() RETURNS int LANGUAGE plpython3u AS 'x'",
    "CREATE FUNCTION f(internal) RETURNS internal LANGUAGE c AS 'x'",
    "CREATE FUNCTION f(record, trigger) RETURNS void LANGUAGE c AS 'x'",
  ]) {
    const before = model(source);
    const text = write(before);
    assert.deepEqual(model(text), before, text);
  }
  assert.match(
    write(model("CREATE FUNCTION f() RETURNS int LANGUAGE c AS 'x', 'y'")),
    /LANGUAGE c AS \$\$x\$\$, \$\$y\$\$/,
  );
});

test("pseudo-types are accepted in every signature position", () => {
  for (const type of [
    "cstring",
    "internal",
    "any",
    "anyelement",
    "anyarray",
    "anynonarray",
    "anyenum",
    "anyrange",
    "anymultirange",
    "anycompatible",
    "anycompatiblearray",
    "anycompatiblenonarray",
    "anycompatiblerange",
    "anycompatiblemultirange",
    "record",
    "trigger",
    "event_trigger",
    "void",
    "language_handler",
    "fdw_handler",
    "table_am_handler",
    "index_am_handler",
    "tsm_handler",
    "pg_ddl_command",
  ]) {
    const name = type === "any" ? '"any"' : type;
    const source = `CREATE FUNCTION f(${name}) RETURNS ${name} LANGUAGE c AS 'x'`;
    assert.equal(
      format(source),
      `${source.replace(name, type === "any" ? '"any"' : type.toUpperCase()).replace(name, type === "any" ? '"any"' : type.toUpperCase())};`,
    );
  }
  assert.deepEqual(
    model("CREATE FUNCTION f(cstring[], record[]) RETURNS SETOF record LANGUAGE c AS 'x'")
      .functions![0]!.signature,
    [{ dimensions: 1, name: "cstring" }, { name: "record" }],
  );
});

test("a polymorphic result needs a polymorphic input of its family", () => {
  const problem = (sql: string) => refusals(sql)[0]!;
  assert.equal(
    problem("CREATE FUNCTION f() RETURNS anyelement LANGUAGE c AS 'x'")[0],
    "InvalidFunctionResult",
  );
  assert.match(
    problem("CREATE FUNCTION f(int) RETURNS anyarray LANGUAGE c AS 'x'")[1],
    /cannot determine result data type\. A result of type anyarray requires at least one input of type anyelement, anyarray, anynonarray, anyenum, anyrange, or anymultirange\.$/,
  );
  assert.match(
    problem("CREATE FUNCTION f(anyelement) RETURNS anyrange LANGUAGE c AS 'x'")[1],
    /type anyrange requires at least one input of type anyrange or anymultirange\.$/,
  );
  assert.match(
    problem("CREATE FUNCTION f(anyelement) RETURNS anycompatible LANGUAGE c AS 'x'")[1],
    /type anycompatible requires at least one input of type anycompatible, anycompatiblearray/,
  );
  assert.match(
    problem("CREATE FUNCTION f(OUT a anyelement) LANGUAGE c AS 'x'")[1],
    /cannot determine result data type/,
  );
  for (const accepted of [
    "CREATE FUNCTION f(anyarray) RETURNS anyelement LANGUAGE c AS 'x'",
    "CREATE FUNCTION f(anymultirange) RETURNS anyrange LANGUAGE c AS 'x'",
    "CREATE FUNCTION f(anycompatiblerange) RETURNS anycompatiblemultirange LANGUAGE c AS 'x'",
    "CREATE FUNCTION f(VARIADIC anyarray) RETURNS int LANGUAGE c AS 'x'",
  ]) {
    assert.doesNotThrow(() => model(accepted), accepted);
  }
});

test("an internal result needs an internal input", () => {
  assert.deepEqual(refusals("CREATE FUNCTION f(int) RETURNS internal LANGUAGE c AS 'x'"), [
    [
      "InvalidFunctionResult",
      'Function public.f: unsafe use of pseudo-type "internal". A result of type internal requires at least one input of type internal.',
    ],
  ]);
  assert.equal(
    refusals("CREATE FUNCTION f(OUT a internal) LANGUAGE c AS 'x'")[0]![0],
    "InvalidFunctionResult",
  );
  assert.doesNotThrow(() =>
    model("CREATE FUNCTION f(internal) RETURNS internal LANGUAGE c AS 'x'"),
  );
});

test("the sql and plpgsql validators refuse the pseudo-types they cannot run", () => {
  assert.deepEqual(refusals("CREATE FUNCTION f() RETURNS cstring LANGUAGE sql AS 'x'"), [
    ["InvalidFunctionResult", "Function public.f: SQL functions cannot return type cstring"],
  ]);
  assert.deepEqual(refusals("CREATE FUNCTION f(internal) RETURNS int LANGUAGE sql AS 'x'"), [
    [
      "InvalidFunctionArguments",
      "Function public.f: SQL functions cannot have arguments of type internal",
    ],
  ]);
  assert.deepEqual(refusals("CREATE FUNCTION f(cstring) RETURNS int LANGUAGE plpgsql AS 'x'"), [
    ["IncompatibleChange", "Function public.f: PL/pgSQL functions cannot accept type cstring"],
  ]);
  assert.deepEqual(refusals("CREATE FUNCTION f() RETURNS \"any\" LANGUAGE plpgsql AS 'x'"), [
    ["IncompatibleChange", "Function public.f: PL/pgSQL functions cannot return type any"],
  ]);
  for (const accepted of [
    "CREATE FUNCTION f(anyelement) RETURNS anyelement LANGUAGE sql AS 'x'",
    "CREATE FUNCTION f(record) RETURNS void LANGUAGE plpgsql AS 'x'",
    "CREATE FUNCTION f() RETURNS event_trigger LANGUAGE plpgsql AS 'x'",
    "CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS 'x'",
    "CREATE FUNCTION f(internal) RETURNS internal LANGUAGE c AS 'x'",
  ]) {
    assert.doesNotThrow(() => model(accepted), accepted);
  }
});

test("a drop and a comment name pseudo-types without the creation rules", () => {
  assert.doesNotThrow(() =>
    model(
      "CREATE FUNCTION f(cstring) RETURNS int LANGUAGE c AS 'x'; DROP FUNCTION f(cstring) RESTRICT; CREATE FUNCTION g(internal) RETURNS int LANGUAGE c AS 'x'; COMMENT ON FUNCTION g(internal) IS 'c'",
    ),
  );
});

test("a function of another language names a shell type, a SQL function does not", () => {
  assert.doesNotThrow(() =>
    model("CREATE TYPE s; CREATE FUNCTION f(s) RETURNS s LANGUAGE internal AS 'int4abs'"),
  );
  assert.equal(
    refusals("CREATE TYPE s; CREATE FUNCTION f(s) RETURNS int LANGUAGE sql AS 'x'")[0]![0],
    "UndeclaredType",
  );
});
