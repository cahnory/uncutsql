// ADR 0061 Decision 7.3, PGO-06-1: the CREATE FUNCTION options WINDOW, LEAKPROOF, SUPPORT, SET of
// any parameter and TRANSFORM, `%TYPE` of a view column, and OR REPLACE in every document. The
// native twin is tests/native/function-options.ts.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseFunction, DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema, schema, toDatabaseSchema } from "../src/index.ts";
import { builtinSettings } from "../src/model/builtin-catalog.ts";
import { resolveSetting, settingElements, settingText } from "../src/model/function-settings.ts";
import { trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);

const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));
const format = (sql: string) => Effect.runSync(schemaDocument.encode(parse(sql)));
const failure = (sql: string): string => {
  const result = Effect.runSync(Effect.result(schemaDocument.decode(sql)));
  assert.ok(Result.isFailure(result), `${sql} is rejected`);
  return String(result.failure);
};
const outcome = (sql: string) => Effect.runSync(Effect.result(toDatabaseSchema(parse(sql))));
const convert = (sql: string): DatabaseSchema => {
  const result = outcome(sql);
  assert.ok(Result.isSuccess(result), `${sql} maps to a model`);
  return result.success;
};
const only = (sql: string): DatabaseFunction => {
  const found = convert(sql).functions ?? [];
  assert.equal(found.length, 1);
  return found[0]!;
};
const problems = (sql: string): { code: string; message: string }[] => {
  const result = outcome(sql);
  assert.ok(Result.isFailure(result), `${sql} is refused`);
  return result.failure.diagnostics.map(({ code, message }) => ({ code, message }));
};
const write = (model: DatabaseSchema): string =>
  Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(JSON.parse(JSON.stringify(model))), schemaDocument.encode),
  );

const head = "CREATE FUNCTION f() RETURNS INTEGER LANGUAGE sql";
const body = "AS 'SELECT 1'";

const fixedPoint = (sql: string, expected = sql): void => {
  const once = format(sql);
  assert.equal(once, `${expected};`);
  assert.equal(format(once), once);
  assert.deepEqual(parse(once), parse(sql));
};

test("WINDOW, LEAKPROOF, SUPPORT and TRANSFORM round-trip", () => {
  for (const option of [
    "WINDOW",
    "LEAKPROOF",
    "NOT LEAKPROOF",
    "SUPPORT g",
    "SUPPORT s.g",
    "SUPPORT pg_catalog.generate_series_int4_support",
    "TRANSFORM FOR TYPE INTEGER",
    "TRANSFORM FOR TYPE INTEGER, FOR TYPE TEXT",
  ]) {
    fixedPoint(`${head} ${option} ${body}`);
  }
  fixedPoint(
    "create function f() returns int window leakproof support s.g transform for type int language sql as 'x'",
    "CREATE FUNCTION f() RETURNS INTEGER WINDOW LEAKPROOF SUPPORT s.g TRANSFORM FOR TYPE INTEGER LANGUAGE sql AS 'x'",
  );
  assert.match(failure(`${head} SUPPORT a.b.c ${body}`), /three-part name/);
  assert.match(failure(`${head} NOT STRICT ${body}`), /LEAKPROOF/);
  assert.match(failure(`${head} TRANSFORM FOR TYPE ${body}`), /type name/);
  for (const tail of [
    `WINDOW WINDOW ${body}`,
    `LEAKPROOF NOT LEAKPROOF ${body}`,
    `SUPPORT a SUPPORT b ${body}`,
    `TRANSFORM FOR TYPE int TRANSFORM FOR TYPE text ${body}`,
  ]) {
    assert.match(failure(`${head} ${tail}`), /ConflictingFunctionOptions/);
  }
});

test("SET of any parameter round-trips in every form", () => {
  for (const option of [
    "SET work_mem TO '64MB'",
    "SET work_mem = '64MB'",
    "SET work_mem FROM CURRENT",
    "SET x.y TO 1",
    "SET x.y TO -3",
    "SET x.y TO 1.50",
    "SET x.y TO true",
    "SET x.y TO on",
    "SET x.y TO off",
    "SET x.y TO foo",
    'SET x.y TO "Foo"',
    "SET x.y TO 'a b'",
    "SET x.\"select\" TO ''",
    "SET datestyle TO iso, dmy",
    "SET search_path TO app, public",
    "SET work_mem TO 1 SET enable_seqscan TO off SET work_mem TO 2",
  ]) {
    fixedPoint(
      `${head} ${option} ${body}`,
      `${head} ${option} ${body}`.replace("TO 1 SET", "TO 1 SET"),
    );
  }
  assert.equal(
    format(`${head} SET work_mem TO +5 SET x.y TO 0x10 SET x.z TO 007 ${body}`),
    `${head} SET work_mem TO 5 SET x.y TO 16 SET x.z TO 7 ${body};`,
  );
  assert.equal(
    format(`${head} SET x.y TO $$q$$ SET x.z = U&'\\0041' ${body}`),
    `${head} SET x.y TO 'q' SET x.z = 'A' ${body};`,
  );
  assert.match(failure(`${head} SET work_mem 1 ${body}`), /TO or =/);
  assert.match(failure(`${head} SET x.y TO select ${body}`), /Expected/);
  assert.match(failure(`${head} SET x.y TO table ${body}`), /Expected/);
  assert.match(failure(`${head} SET x.y TO DEFAULT ${body}`), /SET x.y = DEFAULT is not supported/);
  assert.match(failure(`${head} SET x.select TO 1 ${body}`), /Expected/);
});

test("options are read in any order", () => {
  const sql = (...options: string[]) =>
    parse(`CREATE FUNCTION f() RETURNS integer ${options.join(" ")}`);
  const options = ["LANGUAGE sql", "WINDOW", "LEAKPROOF", "SET work_mem TO 1", "AS 'x'"];
  const reversed = sql(...[...options].reverse());
  assert.equal(
    format(`CREATE FUNCTION f() RETURNS integer ${[...options].reverse().join(" ")}`).startsWith(
      "CREATE FUNCTION",
    ),
    true,
  );
  assert.notDeepEqual(reversed, sql(...options));
  assert.deepEqual(
    only(`CREATE FUNCTION f() RETURNS integer ${[...options].reverse().join(" ")}`).definition,
    only(`CREATE FUNCTION f() RETURNS integer ${options.join(" ")}`).definition,
  );
});

test("the options are absent at their defaults and kept otherwise", () => {
  assert.deepEqual(Object.keys(only(`${head} NOT LEAKPROOF ${body}`).definition), [
    "arguments",
    "language",
    "returns",
    "body",
  ]);
  const fn = only(
    `${head} WINDOW LEAKPROOF SUPPORT generate_series_int4_support SET work_mem TO '64MB' SET x.y FROM CURRENT SET Search_Path = a, "B" ${body}`,
  );
  assert.equal(fn.definition["window"], true);
  assert.equal(fn.definition["leakproof"], true);
  assert.deepEqual(fn.definition["support"], {
    name: "generate_series_int4_support",
    schema: "pg_catalog",
  });
  assert.deepEqual(fn.definition["set"], {
    search_path: 'a, "B"',
    work_mem: "64MB",
    "x.y": { fromCurrent: true },
  });
});

test("setting values are stored as proconfig stores them", () => {
  const text = (name: string, sql: string) =>
    only(`${head} SET ${name} ${sql} ${body}`).definition["set"] as Record<string, string>;
  assert.deepEqual(text("x.y", "TO 'it''s'"), { "x.y": "it's" });
  assert.deepEqual(text("x.y", "TO Foo"), { "x.y": "foo" });
  assert.deepEqual(text("x.y", 'TO "Foo"'), { "x.y": "Foo" });
  assert.deepEqual(text("x.y", "TO 1.0"), { "x.y": "1.0" });
  assert.deepEqual(text("x.y", "TO - 3"), { "x.y": "-3" });
  assert.deepEqual(text("x.y", "TO 99999999999"), { "x.y": "99999999999" });
  assert.deepEqual(text("DATESTYLE", "TO 'ISO', DMY"), { DateStyle: "ISO, dmy" });
  assert.deepEqual(text("TimeZone", "TO 'UTC'"), { TimeZone: "UTC" });
  assert.deepEqual(text("search_path", "TO 'a''b\"c', true, 1"), {
    search_path: '"a\'b""c", "true", 1',
  });
  assert.deepEqual(text("search_path", 'TO select_, "select", int'), {
    search_path: 'select_, "select", "int"',
  });
  // A later SET of the same name, in any case, replaces the earlier one where it was.
  assert.deepEqual(
    Object.entries(
      only(`${head} SET work_mem TO 1 SET enable_seqscan TO off SET WORK_MEM TO 2 ${body}`)
        .definition["set"] as Record<string, string>,
    ),
    [
      ["work_mem", "2"],
      ["enable_seqscan", "off"],
    ],
  );
  assert.deepEqual(only(`${head} SET "X.Y" TO 1 SET x.y TO 2 ${body}`).definition["set"], {
    "X.Y": "2",
  });
  assert.deepEqual(settingElements("search_path", '"a ""b", c, ""'), [
    { quoted: true, value: 'a "b' },
    { quoted: false, value: "c" },
    { quoted: true, value: "" },
  ]);
  assert.deepEqual(
    settingText("search_path", [
      { kind: "identifier", value: "a" },
      { kind: "string", value: "" },
    ]),
    { text: 'a, ""' },
  );
});

test("an unknown, invalid or multi-valued setting is refused as PostgreSQL refuses it", () => {
  assert.deepEqual(problems(`${head} SET nosuch TO 1 ${body}`), [
    {
      code: "IncompatibleChange",
      message: 'Function public.f: unrecognized configuration parameter "nosuch"',
    },
  ]);
  assert.deepEqual(
    problems(`${head} SET nosuch FROM CURRENT ${body}`).map((item) => item.code),
    ["IncompatibleChange"],
  );
  assert.deepEqual(problems(`${head} SET "x.1b" TO 1 ${body}`), [
    {
      code: "IncompatibleChange",
      message: 'Function public.f: invalid configuration parameter name "x.1b"',
    },
  ]);
  assert.deepEqual(problems(`${head} SET work_mem TO 1, 2 ${body}`), [
    {
      code: "InvalidFunctionOptions",
      message: "Function public.f: SET work_mem takes only one argument",
    },
  ]);
  assert.equal(
    only(`${head} SET sort_mem TO 1 SET role TO x SET session_authorization TO y ${body}`)
      .definition["set"] !== undefined,
    true,
  );
});

test("the settings of the catalog resolve to PostgreSQL's spelling", () => {
  assert.ok(builtinSettings().includes("DateStyle"));
  assert.ok(builtinSettings().every((name) => !name.includes(".")));
  assert.deepEqual(resolveSetting("timezone"), { name: "TimeZone" });
  assert.deepEqual(resolveSetting("sort_mem"), { name: "work_mem" });
  assert.deepEqual(resolveSetting("Plpgsql.Extra_Errors"), { name: "Plpgsql.Extra_Errors" });
  assert.ok("message" in resolveSetting("nosuch"));
});

test("SUPPORT resolves to a function of the signature PostgreSQL requires", () => {
  const support = (name: string) => problems(`${head} SUPPORT ${name} ${body}`);
  assert.deepEqual(support("nosuch"), [
    {
      code: "UndeclaredFunction",
      message: "Function public.f: function nosuch(internal) does not exist",
    },
  ]);
  // An existing built-in of another signature, and a built-in looked up in another schema.
  assert.equal(support("pg_catalog.int4pl")[0]!.code, "UndeclaredFunction");
  assert.equal(support("public.generate_series_int4_support")[0]!.code, "UndeclaredFunction");
  assert.deepEqual(support("bernoulli"), [
    {
      code: "InvalidFunctionResult",
      message: "Function public.f: support function bernoulli must return type internal",
    },
  ]);
  assert.equal(
    only(`${head} SUPPORT pg_catalog.generate_series_int4_support ${body}`).definition[
      "support"
    ] !== undefined,
    true,
  );
});

test("TRANSFORM FOR TYPE needs a transform and creates nothing without it", () => {
  const found = problems(`${head} TRANSFORM FOR TYPE integer ${body}`);
  assert.deepEqual(
    found.map((item) => item.code),
    ["UndeclaredTransform"],
  );
  assert.match(found[0]!.message, /transform for type integer language "sql" does not exist/);
});

test("%TYPE of a view column is the type of that column at the statement", () => {
  const view =
    "CREATE TABLE t (a integer, b text); CREATE VIEW v AS SELECT a, b, a + 1 AS c FROM t;";
  const fn = only(
    `${view} CREATE FUNCTION g(x v.b%TYPE) RETURNS v.c%TYPE LANGUAGE sql AS 'SELECT 1'`,
  );
  assert.deepEqual(fn.signature, [{ name: "text" }]);
  assert.deepEqual((fn.definition["returns"] as { type: unknown }).type, { name: "integer" });
  const missing = problems(
    `${view} CREATE FUNCTION g(x v.nope%TYPE) RETURNS int LANGUAGE sql AS 'SELECT 1'`,
  );
  assert.deepEqual(
    missing.map((item) => item.code),
    ["UndeclaredColumn"],
  );
  assert.deepEqual(
    problems(`CREATE FUNCTION g(x w.b%TYPE) RETURNS int LANGUAGE sql AS 'SELECT 1'`).map(
      (item) => item.code,
    ),
    ["UndeclaredTable"],
  );
});

test("OR REPLACE changing the routine kind is WrongObjectKind", () => {
  const plain = `CREATE FUNCTION f() RETURNS integer ${body.replace("AS", "LANGUAGE sql AS")}`;
  const window = `CREATE OR REPLACE FUNCTION f() RETURNS integer LANGUAGE sql WINDOW ${body}`;
  assert.deepEqual(
    problems(`${plain}; ${window}`).map((item) => item.code),
    ["WrongObjectKind"],
  );
  assert.match(problems(`${plain}; ${window}`)[0]!.message, /cannot change routine kind/);
  const replaced = only(
    `${window.replace("OR REPLACE ", "")}; CREATE OR REPLACE FUNCTION f() RETURNS integer LANGUAGE sql WINDOW LEAKPROOF ${body}`,
  );
  assert.equal(replaced.definition["leakproof"], true);
  // Everything the old function set is replaced, not merged.
  assert.equal(
    only(
      `CREATE FUNCTION f() RETURNS integer LANGUAGE sql LEAKPROOF SET work_mem TO 1 ${body}; CREATE OR REPLACE FUNCTION f() RETURNS integer LANGUAGE sql ${body}`,
    ).definition["set"],
    undefined,
  );
});

test("fromDatabaseSchema writes every option and the model reads it back", () => {
  const sql = `${head} WINDOW LEAKPROOF SUPPORT generate_series_int4_support SET work_mem TO '64MB' SET x.y FROM CURRENT SET search_path = a, "B", '' SET x.n TO -3 SET x.s TO 'a, b' SET DateStyle TO 'ISO', 'DMY' ${body}`;
  const model = convert(sql);
  const written = write(model);
  assert.match(written, /LANGUAGE sql WINDOW /);
  assert.match(written, / LEAKPROOF /);
  assert.match(written, / SUPPORT pg_catalog\.generate_series_int4_support /);
  assert.match(written, / SET work_mem TO '64MB'/);
  assert.match(written, / SET x\.y FROM CURRENT/);
  assert.match(written, / SET search_path TO a, "B", ''/);
  assert.match(written, / SET x\.n TO -3/);
  assert.match(written, / SET datestyle TO 'ISO', 'DMY'/);
  assert.deepEqual(convert(written), model);
  // A model PostgreSQL would refuse is refused by the writer.
  const bad = JSON.parse(JSON.stringify(model)) as DatabaseSchema;
  (bad.functions![0]!.definition as Record<string, unknown>)["set"] = { nosuch: "1" };
  assert.ok(Result.isFailure(Effect.runSync(Effect.result(fromDatabaseSchema(bad)))));
});

test("generated output is unchanged for functions that use none of the options", () => {
  assert.equal(
    write(
      convert(
        "CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql STABLE STRICT SECURITY DEFINER PARALLEL SAFE COST 2 SET search_path = a, \"B\" AS 'SELECT a'",
      ),
    ),
    'CREATE FUNCTION public.f(a INTEGER) RETURNS INTEGER LANGUAGE sql STABLE PARALLEL SAFE STRICT SECURITY DEFINER COST 2 SET search_path TO a, "B" AS $$SELECT a$$;',
  );
});
