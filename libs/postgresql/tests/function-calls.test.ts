// ADR 0023 Decision 5: calls to declared functions in schema expressions, their diagnostics, the
// dependents map and the language service references.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import { functionKey } from "@uncutsql/core";
import type { DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema, functionDependents, schema, toDatabaseSchema } from "../src/index.ts";
import { languageService } from "../src/language-service.ts";
import { builtinFunctionNames } from "../src/model/builtin-functions.ts";
import { trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);

const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));
const convert = (sql: string): DatabaseSchema => Effect.runSync(toDatabaseSchema(parse(sql)));
const diagnostics = (sql: string) => {
  const result = Effect.runSync(Effect.result(toDatabaseSchema(parse(sql))));
  assert.ok(Result.isFailure(result), `${sql} maps to a model`);
  return result.failure.diagnostics;
};
const codes = (sql: string) => diagnostics(sql).map((item) => item.code);
const write = (model: DatabaseSchema): string =>
  Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(JSON.parse(JSON.stringify(model))), schemaDocument.encode),
  );

const imm = (name: string, args = "a integer", returns = "integer") =>
  `CREATE FUNCTION ${name}(${args}) RETURNS ${returns} LANGUAGE sql IMMUTABLE AS 'SELECT 1';`;
const vol = (name: string) =>
  `CREATE FUNCTION ${name}(a integer) RETURNS integer LANGUAGE sql AS 'SELECT 1';`;
const srf = (name: string) =>
  `CREATE FUNCTION ${name}() RETURNS SETOF integer LANGUAGE sql IMMUTABLE AS 'SELECT 1';`;

test("the built-in list holds the names of pg_catalog", () => {
  assert.equal(builtinFunctionNames().size, 2788);
  for (const name of ["now", "lower", "count", "row_number", "generate_series", "nextval"]) {
    assert.ok(builtinFunctionNames().has(name), name);
  }
  assert.ok(!builtinFunctionNames().has("uuid_generate_v4"));
});

/** The call a default holds in the model of a one-column table. */
const defaultCall = (sql: string) => {
  const column = convert(sql).tables[0]!.columns![0]!;
  return column.constraints!.find((item) => item.kind === "Default")!.properties["expression"];
};

test("a resolved call is qualified, so f(a) and public.f(a) give one model", () => {
  const unqualified = convert(`${imm("f")} CREATE TABLE t (a integer DEFAULT f(1))`);
  const qualified = convert(`${imm("f")} CREATE TABLE t (a integer DEFAULT public.f(1))`);
  assert.deepEqual(unqualified, qualified);
  assert.deepEqual(defaultCall(`${imm("f")} CREATE TABLE t (a integer DEFAULT f(1))`), {
    _tag: "FunctionCall",
    arguments: [{ _tag: "NumericLiteral", value: "1" }],
    name: "f",
    schema: "public",
  });
});

test("built-in calls are unchanged and record no dependency", () => {
  const sql = "CREATE TABLE t (a timestamptz DEFAULT now())";
  assert.deepEqual(defaultCall(sql), {
    _tag: "FunctionCall",
    arguments: [],
    name: "now",
  });
  assert.deepEqual(defaultCall("CREATE TABLE t (a timestamptz DEFAULT pg_catalog.now())"), {
    _tag: "FunctionCall",
    arguments: [],
    name: "now",
    schema: "pg_catalog",
  });
  assert.equal(functionDependents(convert(sql)).size, 0);
});

test("calls resolve in every position and functionDependents lists their kinds", () => {
  const model = convert(`
    CREATE SCHEMA app;
    ${imm("app.f")}
    ${imm("app.g", "a integer, b integer DEFAULT 1")}
    CREATE FUNCTION app.h(x integer DEFAULT app.f(1)) RETURNS integer LANGUAGE sql AS 'SELECT x';
    CREATE TABLE app.t (
      a integer DEFAULT app.f(1) CHECK (app.f(a) > 0),
      b integer GENERATED ALWAYS AS (app.f(a)) STORED,
      c integer,
      CONSTRAINT k CHECK (app.f(c) > 0)
    );
    ALTER TABLE app.t ALTER COLUMN c SET DEFAULT app.f(2);
    CREATE INDEX i ON app.t ((app.f(a)));
    CREATE INDEX j ON app.t (a) WHERE app.f(a) > 0;
    CREATE VIEW app.v AS SELECT app.f(a) FROM app.t;
    CREATE MATERIALIZED VIEW app.m AS SELECT app.f(a) FROM app.t`);
  const fn = (name: string) => model.functions!.find((item) => item.name === name)!;
  const dependents = functionDependents(model).get(functionKey(fn("f")))!;
  const summary = dependents.map(
    (item) =>
      `${item.kind}:${item.identity.name}${item.column === undefined ? "" : `.${item.column}`}${
        item.constraint === undefined ? "" : `/${item.constraint}`
      }${item.index === undefined ? "" : `#${item.index}`}`,
  );
  assert.deepEqual(
    summary.toSorted(),
    [
      "check constraint:t.a",
      "check constraint:t/k",
      "column default:t.c",
      "column default:t.a",
      "function argument default:h",
      "generated column:t.b",
      "index:t#i",
      "index:t#j",
      "materialized view:m",
      "view:v",
    ].toSorted(),
  );
  const argument = dependents.find((item) => item.kind === "function argument default")!;
  assert.equal(argument.argument, 0);
  assert.equal(argument.function, functionKey(fn("h")));
  assert.equal(functionDependents(model).get(functionKey(fn("g"))), undefined);
});

test("a call with several candidates depends on all of them", () => {
  const model = convert(`
    ${imm("g", "a integer")}
    ${imm("g", "a integer, b integer DEFAULT 1")}
    ${imm("g", "a integer, b integer, c integer")}
    CREATE TABLE t (x integer CHECK (g(1) > 0), y integer CHECK (g(1, 2, 3) > 0))`);
  const candidates = model.functions!.map((item) => ({
    arity: (item.definition["arguments"] as unknown[]).length,
    dependents: functionDependents(model).get(functionKey(item))?.length ?? 0,
  }));
  assert.deepEqual(candidates, [
    { arity: 1, dependents: 1 },
    { arity: 2, dependents: 1 },
    { arity: 3, dependents: 1 },
  ]);
  // g(1) fits g(integer) and g(integer, integer DEFAULT 1); g(1, 2, 3) fits only the last.
  const first = functionDependents(model).get(functionKey(model.functions![0]!))!;
  assert.equal(first.length, 1);
});

test("UndeclaredFunction covers unknown names, qualified calls, arity and later declarations", () => {
  const all = (sql: string) => diagnostics(sql).map((item) => `${item.code}: ${item.message}`);
  assert.match(
    all("CREATE TABLE t (a uuid DEFAULT uuid_generate_v4())").join(),
    /UndeclaredFunction.*uuid_generate_v4.*not a built-in/,
  );
  assert.deepEqual(codes("CREATE TABLE t (a integer DEFAULT app.f())"), ["UndeclaredFunction"]);
  assert.match(
    all("CREATE TABLE t (a integer DEFAULT pg_catalog.nothere())").join(),
    /pg_catalog has no function/,
  );
  // The message names the declared overloads and a later declaration.
  const arity = all(`${imm("f")} CREATE TABLE t (b integer DEFAULT f())`).join();
  assert.match(arity, /declared overloads: public\.f\(integer\)/);
  const later = all(`CREATE TABLE t (b integer DEFAULT f(1)); ${imm("f")}`).join();
  assert.match(later, /also declared later/);
  // The default of a function sees earlier functions, not itself.
  assert.deepEqual(
    codes(`CREATE FUNCTION f(a integer DEFAULT f(1)) RETURNS integer LANGUAGE sql AS 'SELECT 1'`),
    ["UndeclaredFunction"],
  );
  // A declaration in another schema is another function.
  assert.deepEqual(
    codes(`CREATE SCHEMA app; ${imm("app.f")} CREATE TABLE t (a integer DEFAULT f(1))`),
    ["UndeclaredFunction"],
  );
});

test("AmbiguousFunctionCall is judged over the whole document", () => {
  const lower = imm("lower", "a integer[]", "text");
  const ambiguous = diagnostics(`${lower} CREATE TABLE t (a text DEFAULT lower('A'))`);
  assert.deepEqual(
    ambiguous.map((item) => item.code),
    ["AmbiguousFunctionCall"],
  );
  assert.match(ambiguous[0]!.message, /public\.lower\(…\) or pg_catalog\.lower\(…\)/);
  // A later declaration still makes the call ambiguous.
  assert.deepEqual(codes(`CREATE TABLE t (a text DEFAULT lower('A')); ${lower}`), [
    "AmbiguousFunctionCall",
  ]);
  // Qualified, each spelling is accepted and the model says which it is.
  const model = convert(
    `${lower} CREATE TABLE t (a text DEFAULT pg_catalog.lower('A') CHECK (public.lower(ARRAY[1]) = 'x'))`,
  );
  const sql = write(model);
  assert.match(sql, /pg_catalog\.lower\('A'\)/);
  assert.match(sql, /public\.lower\(ARRAY\[1\]\)/);
  assert.deepEqual(convert(sql), model);
});

test("fromDatabaseSchema writes a built-in call whose name is declared as pg_catalog.f", () => {
  const lower = imm("lower", "a integer[]", "text");
  const model = convert(`${lower} CREATE TABLE t (a text DEFAULT pg_catalog.lower('A'))`);
  // The model of an introspected database writes the built-in bare.
  const bare = JSON.parse(JSON.stringify(model).replace('"schema":"pg_catalog",', ""));
  assert.match(write(bare), /DEFAULT pg_catalog\.lower\('A'\)/);
  assert.deepEqual(convert(write(bare)), bare);
});

test("FunctionNotImmutable applies to indexes and generated columns, not to CHECK or defaults", () => {
  const setup = `${vol("f")} CREATE TABLE t (a integer)`;
  assert.deepEqual(codes(`${setup}; CREATE INDEX i ON t ((f(a)))`), ["FunctionNotImmutable"]);
  assert.deepEqual(codes(`${setup}; CREATE INDEX i ON t (a) WHERE f(a) > 0`), [
    "FunctionNotImmutable",
  ]);
  assert.deepEqual(
    codes(`${vol("f")} CREATE TABLE t (a integer, b integer GENERATED ALWAYS AS (f(a)) STORED)`),
    ["FunctionNotImmutable"],
  );
  // Stable is not immutable either; PostgreSQL's inlining is not modeled (deliberately stricter).
  assert.deepEqual(
    codes(
      `CREATE FUNCTION s(a integer) RETURNS integer LANGUAGE sql STABLE AS 'SELECT a'; ${setup}; CREATE INDEX i ON t ((s(a)))`,
    ),
    ["FunctionNotImmutable"],
  );
  assert.doesNotThrow(() =>
    convert(`${vol("f")} CREATE TABLE t (a integer DEFAULT f(1) CHECK (f(a) > 0))`),
  );
  // Every candidate must be immutable.
  assert.deepEqual(
    codes(
      `${imm("g")} CREATE FUNCTION g(a integer, b integer DEFAULT 1) RETURNS integer LANGUAGE sql AS 'SELECT 1'; ${setup}; CREATE INDEX i ON t ((g(a)))`,
    ),
    ["FunctionNotImmutable"],
  );
});

test("UserFunctionInVirtualColumn replaces the immutability check for a virtual column", () => {
  assert.deepEqual(
    codes(`${imm("f")} CREATE TABLE t (a integer, b integer GENERATED ALWAYS AS (f(a)) VIRTUAL)`),
    ["UserFunctionInVirtualColumn"],
  );
  assert.doesNotThrow(() =>
    convert(
      `${imm("f")} CREATE TABLE t (a integer, b integer GENERATED ALWAYS AS (abs(a)) VIRTUAL, c integer GENERATED ALWAYS AS (f(a)) STORED)`,
    ),
  );
});

test("TriggerFunctionCall is reported in any position", () => {
  const trg = `CREATE FUNCTION trg() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';`;
  assert.deepEqual(codes(`${trg} CREATE TABLE t (a integer CHECK (trg() IS NULL))`), [
    "TriggerFunctionCall",
  ]);
  assert.deepEqual(codes(`${trg} CREATE VIEW v AS SELECT trg()`), ["TriggerFunctionCall"]);
});

test("SetReturningFunctionCall is reported in defaults, CHECK, generated columns and indexes", () => {
  const setup = srf("s");
  for (const sql of [
    `${setup} CREATE TABLE t (a integer DEFAULT s())`,
    `${setup} CREATE TABLE t (a integer CHECK (s() > 0))`,
    `${setup} CREATE TABLE t (a integer, b integer GENERATED ALWAYS AS (s()) STORED)`,
    `${setup} CREATE TABLE t (a integer); CREATE INDEX i ON t ((s()))`,
    `${setup} CREATE TABLE t (a integer); CREATE INDEX i ON t (a) WHERE s() > 0`,
    `${setup} CREATE FUNCTION g(a integer DEFAULT s()) RETURNS integer LANGUAGE sql AS 'SELECT 1'`,
    `CREATE FUNCTION s() RETURNS TABLE (x integer) LANGUAGE sql IMMUTABLE AS 'SELECT 1'; CREATE TABLE t (a integer DEFAULT s())`,
  ]) {
    assert.deepEqual(codes(sql), ["SetReturningFunctionCall"], sql);
  }
  // A view may select from a set-returning function.
  assert.doesNotThrow(() => convert(`${setup} CREATE VIEW v AS SELECT s()`));
});

test("argument defaults call functions declared earlier", () => {
  const model = convert(`
    ${imm("f")}
    CREATE FUNCTION g(x integer DEFAULT f(1)) RETURNS integer LANGUAGE sql AS 'SELECT x'`);
  const args = model.functions![1]!.definition["arguments"] as {
    default: { schema: string };
  }[];
  assert.equal(args[0]!.default.schema, "public");
  assert.deepEqual(convert(write(model)), model);
});

test("the language service resolves calls as references to declared functions", () => {
  const source = `CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql AS 'SELECT a';
CREATE FUNCTION f(a text) RETURNS text LANGUAGE sql AS 'SELECT a';
CREATE TABLE t (a integer DEFAULT f(1), b integer DEFAULT now());
CREATE INDEX i ON t ((public.f(a)));`;
  const analysis = languageService.analyze(source);
  const key = JSON.stringify(["pg_proc", "public", "f"]);
  const declarations = analysis.declarations.filter((item) => item.key === key);
  assert.equal(declarations.length, 2);
  const references = analysis.references.filter((item) => item.key === key);
  assert.deepEqual(
    references.map((item) => source.slice(item.start, item.end)),
    ["f", "public.f"],
  );
  assert.deepEqual(
    references.map((item) => source.slice(item.selection!.start, item.selection!.end)),
    ["f", "f"],
  );
  // The call name is not an unresolved column name, and a built-in has no reference.
  assert.ok(!(analysis.unresolvedNames ?? []).some((item) => item.nameKey === "f"));
  assert.equal(analysis.references.length, 2);
});

test("functionDependents reports a function that names a SUPPORT function", () => {
  const model = convert(`
    CREATE FUNCTION gs_support(internal) RETURNS internal LANGUAGE internal AS 'generate_series_int4_support';
    CREATE FUNCTION gs(integer, integer) RETURNS SETOF integer LANGUAGE internal IMMUTABLE STRICT SUPPORT gs_support AS 'generate_series_int4'`);
  const support = model.functions!.find((item) => item.name === "gs_support")!;
  const gs = model.functions!.find((item) => item.name === "gs")!;
  assert.deepEqual(functionDependents(model).get(functionKey(support)), [
    { function: functionKey(gs), identity: gs.identity, kind: "function support" },
  ]);
});
