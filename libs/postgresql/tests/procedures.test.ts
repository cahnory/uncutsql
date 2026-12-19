// ADR 0061 Decision 7.7, PGO-06-3: CREATE [OR REPLACE] PROCEDURE, the `kind` key and the one name
// space of routines. The native twin is tests/native/procedures.ts.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseFunction, DatabaseSchema } from "@uncutsql/core";

import {
  encodeMigration,
  fromDatabaseSchema,
  lowerMigration,
  schema,
  toDatabaseSchema,
} from "../src/index.ts";
import { trivia } from "../src/tokens.ts";
import { modelOf, upMigration } from "./workflow.ts";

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
const codes = (sql: string): string[] => problems(sql).map(({ code }) => code);

const tail = "LANGUAGE sql AS 'SELECT 1'";
const procedure = (head: string) => `CREATE PROCEDURE ${head} ${tail}`;

test("CREATE PROCEDURE forms round-trip", () => {
  for (const sql of [
    `CREATE PROCEDURE p() ${tail}`,
    `CREATE PROCEDURE public.p() ${tail}`,
    `CREATE OR REPLACE PROCEDURE p() ${tail}`,
    `CREATE PROCEDURE p(INTEGER, a INTEGER, IN b INTEGER, OUT c INTEGER, INOUT d INTEGER) ${tail}`,
    `CREATE PROCEDURE p(VARIADIC a INTEGER[]) ${tail}`,
    `CREATE PROCEDURE p(a INTEGER DEFAULT 1, b INTEGER = 2) ${tail}`,
    `CREATE PROCEDURE p() LANGUAGE sql SECURITY INVOKER AS 'SELECT 1'`,
    `CREATE PROCEDURE p() LANGUAGE sql EXTERNAL SECURITY DEFINER AS 'SELECT 1'`,
    `CREATE PROCEDURE p() LANGUAGE sql SET work_mem TO '4MB' SET search_path FROM CURRENT AS 'SELECT 1'`,
    `CREATE PROCEDURE p() LANGUAGE plpgsql TRANSFORM FOR TYPE INTEGER AS 'BEGIN END'`,
    `CREATE PROCEDURE p() LANGUAGE c AS 'obj', 'symbol'`,
    `CREATE PROCEDURE p() AS 'SELECT 1' LANGUAGE sql`,
    `CREATE PROCEDURE p() LANGUAGE sql RETURN 1`,
  ]) {
    const once = format(sql);
    assert.equal(once, `${sql};`);
    assert.equal(format(once), once);
    assert.deepEqual(parse(once), parse(sql));
  }
  assert.equal(
    format("create procedure p(a int = 1) language sql as 'SELECT 1'"),
    "CREATE PROCEDURE p(a INTEGER = 1) LANGUAGE sql AS 'SELECT 1';",
  );
  assert.deepEqual(parse(procedure("p()"))[0], {
    ...parse(procedure("p()"))[0]!,
    kind: "procedure",
  });
});

test("a procedure has no RETURNS and none of the function-only options", () => {
  assert.match(failure(`CREATE PROCEDURE p() RETURNS INTEGER ${tail}`), /./);
  for (const option of [
    "WINDOW",
    "STRICT",
    "RETURNS NULL ON NULL INPUT",
    "CALLED ON NULL INPUT",
    "IMMUTABLE",
    "STABLE",
    "VOLATILE",
    "PARALLEL SAFE",
    "COST 5",
    "ROWS 5",
    "LEAKPROOF",
    "NOT LEAKPROOF",
    "SUPPORT f",
  ]) {
    assert.match(
      failure(`CREATE PROCEDURE p() LANGUAGE sql ${option} AS 'SELECT 1'`),
      /invalid attribute in procedure definition/,
      option,
    );
  }
  // Still one option once: a repeated one is the existing refusal.
  assert.match(
    failure(`CREATE PROCEDURE p() LANGUAGE sql LANGUAGE sql AS 'SELECT 1'`),
    /conflicting or redundant options/,
  );
  // A function still takes them.
  assert.equal(
    format(`CREATE FUNCTION f() RETURNS INTEGER LANGUAGE sql STRICT AS 'SELECT 1'`),
    `CREATE FUNCTION f() RETURNS INTEGER LANGUAGE sql STRICT AS 'SELECT 1';`,
  );
});

test("a procedure is a functions entry with kind procedure and no result", () => {
  const found = only(procedure("p(a integer, OUT b integer, INOUT c integer DEFAULT 1)"));
  assert.equal(found.definition["kind"], "procedure");
  assert.equal("returns" in found.definition, false);
  assert.deepEqual(found.signature, [{ name: "integer" }, { name: "integer" }]);
  assert.deepEqual(
    (found.definition["arguments"] as { mode?: string }[]).map((argument) => argument.mode),
    [undefined, "out", "inout"],
  );
  assert.equal(only(`CREATE FUNCTION f() RETURNS integer ${tail}`).definition["kind"], undefined);
  // The options a procedure takes are recorded as for a function.
  const options = only(
    `CREATE PROCEDURE p() LANGUAGE sql SECURITY DEFINER SET work_mem TO '4MB' AS 'SELECT 1'`,
  );
  assert.equal(options.definition["security"], "definer");
  assert.deepEqual(options.definition["set"], { work_mem: "4MB" });
});

test("a procedure round-trips through fromDatabaseSchema", () => {
  const sql = [
    `CREATE PROCEDURE p(a INTEGER, OUT b INTEGER, INOUT c INTEGER DEFAULT 1, VARIADIC d INTEGER[]) LANGUAGE sql SECURITY DEFINER SET work_mem TO '4MB' AS 'SELECT 1'`,
    `CREATE FUNCTION f(a INTEGER) RETURNS INTEGER LANGUAGE sql AS 'SELECT 1'`,
  ].join(";\n");
  // OUT after VARIADIC is refused: keep VARIADIC last.
  const model = convert(
    sql.replace(
      "OUT b INTEGER, INOUT c INTEGER DEFAULT 1, VARIADIC d INTEGER[]",
      "OUT b INTEGER, INOUT c INTEGER DEFAULT 1",
    ),
  );
  const written = Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(JSON.parse(JSON.stringify(model))), schemaDocument.encode),
  );
  assert.match(
    written,
    /CREATE PROCEDURE public\.p\(a INTEGER, OUT b INTEGER, INOUT c INTEGER DEFAULT 1\)/,
  );
  assert.doesNotMatch(written, /CREATE FUNCTION public\.p/);
  assert.deepEqual(convert(written), model);
});

test("functions and procedures share one name space", () => {
  const fn = `CREATE FUNCTION p(a integer) RETURNS integer ${tail}`;
  const proc = procedure("p(a integer)");
  assert.deepEqual(codes(`${proc}; ${fn}`), ["DuplicateFunction"]);
  assert.deepEqual(codes(`${fn}; ${proc}`), ["DuplicateFunction"]);
  assert.deepEqual(codes(`${proc}; ${proc}`), ["DuplicateFunction"]);
  // OUT arguments are not part of the signature.
  assert.deepEqual(codes(`${procedure("q(OUT a integer)")}; ${procedure("q(OUT b text)")}`), [
    "DuplicateFunction",
  ]);
  // Another input type is another overload, whatever the kind.
  assert.equal(
    convert(`${proc}; CREATE FUNCTION p(a text) RETURNS integer ${tail}`).functions?.length,
    2,
  );
  assert.match(
    problems(`${proc}; ${proc}`)[0]!.message,
    /Procedure public\.p\(integer\) already exists|declared twice/,
  );
});

test("OR REPLACE replaces a procedure and refuses another kind", () => {
  const proc = procedure("p(a integer)");
  const replaced = only(
    `${proc}; CREATE OR REPLACE PROCEDURE p(a integer) LANGUAGE sql AS 'SELECT 2'`,
  );
  assert.equal(replaced.definition["body"], "SELECT 2");
  for (const [first, second] of [
    [proc, `CREATE OR REPLACE FUNCTION p(a integer) RETURNS integer ${tail}`],
    [
      `CREATE FUNCTION p(a integer) RETURNS integer ${tail}`,
      `CREATE OR REPLACE PROCEDURE p(a integer) ${tail}`,
    ],
  ] as const) {
    const found = problems(`${first}; ${second}`);
    assert.deepEqual(
      found.map(({ code }) => code),
      ["WrongObjectKind"],
    );
    assert.match(found[0]!.message, /cannot change routine kind/);
  }
  // The other replacement rules hold for a procedure.
  assert.deepEqual(codes(`${proc}; CREATE OR REPLACE PROCEDURE p(b integer) ${tail}`), [
    "InvalidFunctionReplacement",
  ]);
  assert.deepEqual(
    codes(
      `${procedure("p(a integer DEFAULT 1)")}; CREATE OR REPLACE PROCEDURE p(a integer) ${tail}`,
    ),
    ["InvalidFunctionReplacement"],
  );
  assert.deepEqual(
    codes(
      `${procedure("p(a integer)")}; CREATE OR REPLACE PROCEDURE p(a integer, OUT b integer) ${tail}`,
    ),
    ["InvalidFunctionReplacement"],
  );
});

test("procedure argument rules mirror PostgreSQL 18.7", () => {
  const rules: readonly [string, string, string][] = [
    [
      "p(OUT a integer DEFAULT 1)",
      "InvalidFunctionArguments",
      "only input parameters can have default values",
    ],
    [
      "p(a integer DEFAULT 1, OUT b integer)",
      "InvalidFunctionArguments",
      "procedure OUT parameters cannot appear after one with a default value",
    ],
    [
      "p(a integer DEFAULT 1, j integer)",
      "InvalidFunctionArguments",
      "input parameters after one with a default value",
    ],
    ["p(a integer, a text)", "InvalidFunctionArguments", 'parameter name "a" used more than once'],
    [
      "p(INOUT a integer, a text)",
      "InvalidFunctionArguments",
      'parameter name "a" used more than once',
    ],
    [
      "p(OUT a integer, OUT a text)",
      "InvalidFunctionArguments",
      'parameter name "a" used more than once',
    ],
    ["p(VARIADIC a integer)", "IncompatibleChange", "VARIADIC parameter must be an array"],
    [
      "p(VARIADIC a integer[], b integer)",
      "IncompatibleChange",
      "VARIADIC parameter must be the last input parameter",
    ],
    [
      "p(VARIADIC a integer[], OUT b integer)",
      "IncompatibleChange",
      "VARIADIC parameter must be the last parameter",
    ],
  ];
  for (const [head, code, message] of rules) {
    const found = problems(procedure(head));
    assert.deepEqual(
      found.map((item) => item.code),
      [code],
      head,
    );
    assert.ok(found[0]!.message.includes(message), `${head}: ${found[0]!.message}`);
  }
  // Accepted: INOUT after a default, an input after an OUT, a pure input and output of one name,
  // an OUT before VARIADIC.
  for (const head of [
    "p(a integer DEFAULT 1, INOUT b integer DEFAULT 2)",
    "p(OUT a integer, b integer DEFAULT 1)",
    "p(a integer, OUT a integer)",
    "p(OUT a integer, VARIADIC b integer[])",
    "p(OUT a integer, OUT b text)",
  ]) {
    assert.equal(only(procedure(head)).definition["kind"], "procedure", head);
  }
  // A function refuses the same repeated name.
  assert.deepEqual(codes(`CREATE FUNCTION f(a integer, a text) RETURNS integer ${tail}`), [
    "InvalidFunctionArguments",
  ]);
});

test("TRANSFORM needs a transform and CALL stays unparsed", () => {
  const found = problems(
    `CREATE PROCEDURE p() LANGUAGE plpgsql TRANSFORM FOR TYPE integer AS 'BEGIN END'`,
  );
  assert.deepEqual(
    found.map(({ code }) => code),
    ["UndeclaredTransform"],
  );
  assert.match(failure("CALL p()"), /./);
});

test("a procedure is not a function in a query, and DROP FUNCTION refuses it", () => {
  const proc = procedure("p(a integer)");
  const call = problems(`${proc}; CREATE VIEW v AS SELECT public.p(1) AS x`);
  assert.deepEqual(
    call.map(({ code }) => code),
    ["WrongObjectKind"],
  );
  assert.match(call[0]!.message, /is a procedure/);
  assert.deepEqual(codes(`${proc}; CREATE VIEW v AS SELECT p(1) AS x`), ["WrongObjectKind"]);
  // Where no procedure has that arity, the call is undeclared.
  assert.deepEqual(codes(`${proc}; CREATE VIEW v AS SELECT p(1, 2) AS x`), ["UndeclaredFunction"]);
  // The name of a procedure and a function can differ by arity: the function is still found.
  assert.equal(
    convert(
      `${proc}; CREATE FUNCTION p(a integer, b integer) RETURNS integer ${tail}; CREATE VIEW v AS SELECT public.p(1, 2) AS x`,
    ).views?.length,
    1,
  );
  const drop = problems(`${proc}; DROP FUNCTION p(integer) RESTRICT`);
  assert.deepEqual(
    drop.map(({ code }) => code),
    ["WrongObjectKind"],
  );
  assert.match(drop[0]!.message, /is not a function/);
  // A function is still dropped.
  assert.equal(
    convert(
      `CREATE FUNCTION p(a integer) RETURNS integer ${tail}; DROP FUNCTION p(integer) RESTRICT`,
    ).functions,
    undefined,
  );
});

test("generate creates a procedure as a procedure", () => {
  const before = modelOf("CREATE TABLE t (a integer)");
  const after = modelOf(`CREATE TABLE t (a integer); ${procedure("p()")}`);
  const result = Effect.runSync(
    Effect.result(lowerMigration(upMigration(before, after), before, after)),
  );
  assert.ok(Result.isSuccess(result));
  assert.match(Effect.runSync(encodeMigration(result.success)), /CREATE PROCEDURE public\.p\(\)/);
});
