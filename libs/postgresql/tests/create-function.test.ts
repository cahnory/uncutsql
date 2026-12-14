// ADR 0023 Decisions 2 and 3: dollar-quoted function bodies and CREATE [OR REPLACE] FUNCTION
// syntax. The model is in functions.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";

import { createFunction, schema, toDatabaseSchema } from "../src/index.ts";
import { functionBodyValue, trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);
const bodyDocument = document(functionBodyValue, trivia);

const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));
const format = (sql: string) => Effect.runSync(schemaDocument.encode(parse(sql)));
const failure = (sql: string): string => {
  const result = Effect.runSync(Effect.result(schemaDocument.decode(sql)));
  assert.ok(Result.isFailure(result), `${sql} is rejected`);
  return String(result.failure);
};
const bodyOf = (sql: string) => Effect.runSync(bodyDocument.decode(sql));
const bodyFailure = (sql: string): string => {
  const result = Effect.runSync(Effect.result(bodyDocument.decode(sql)));
  assert.ok(Result.isFailure(result), `${sql} is rejected`);
  return String(result.failure);
};

const fixedPoint = (sql: string, expected = sql): void => {
  const once = format(sql);
  assert.equal(once, `${expected};`);
  assert.equal(format(once), once);
  assert.deepEqual(parse(once), parse(sql));
};

test("dollar-quoted bodies keep their tag and raw text", () => {
  assert.deepEqual(bodyOf("$$ a 'x' $$"), { quoting: "dollar", tag: "", text: " a 'x' " });
  assert.deepEqual(bodyOf("$_$ x $_$"), { quoting: "dollar", tag: "_", text: " x " });
  assert.deepEqual(bodyOf("$func$ x $func$"), { quoting: "dollar", tag: "func", text: " x " });
  assert.deepEqual(bodyOf("$é$ x $é$"), { quoting: "dollar", tag: "é", text: " x " });
  assert.deepEqual(bodyOf("$f$ a $$b$x$$ c $f$"), {
    quoting: "dollar",
    tag: "f",
    text: " a $$b$x$$ c ",
  });
  // Tags are case-sensitive and the first occurrence closes the body.
  assert.deepEqual(bodyOf("$Tag$x$tag$Tag$"), { quoting: "dollar", tag: "Tag", text: "x$tag" });
  assert.deepEqual(bodyOf("$$a$$"), { quoting: "dollar", tag: "", text: "a" });
  assert.deepEqual(bodyOf("$a$x\r\ny$a$"), { quoting: "dollar", tag: "a", text: "x\r\ny" });
});

test("a body token follows its own quoting rules", () => {
  assert.deepEqual(bodyOf("'it''s'"), { quoting: "standard", text: "it''s" });
  assert.deepEqual(bodyOf("E'a\\'b\\\\'"), { quoting: "escape", text: "a\\'b\\\\" });
  assert.match(bodyFailure("$1"), /positional parameters/);
  assert.match(bodyFailure("$a"), /\$tag\$/);
  assert.match(bodyFailure("$1a$ x $1a$"), /positional parameters/);
  assert.match(bodyFailure("$a$ x $b$"), /closing \$a\$/);
  assert.match(bodyFailure("'open"), /closing '/);
  assert.match(bodyFailure("x"), /function body/);
});

test("joined constants and Unicode strings are bodies of their value", () => {
  assert.deepEqual(bodyOf("'SELECT '\n' 1'"), { quoting: "standard", text: "SELECT  1" });
  assert.deepEqual(bodyOf("E'a\\n'\n'it''s'"), { quoting: "standard", text: "a\nit''s" });
  assert.deepEqual(bodyOf("U&'a\\0027b'"), { quoting: "standard", text: "a''b" });
  assert.deepEqual(bodyOf("'a' 'b'".slice(0, 3)), { quoting: "standard", text: "a" });
  assert.match(
    format("CREATE FUNCTION f() RETURNS INTEGER LANGUAGE sql AS 'SELECT '\n'1'"),
    /AS 'SELECT 1'/,
  );
});

test("an unterminated dollar quote is a committed error at its opening", () => {
  const result = Effect.runSync(Effect.result(bodyDocument.decode("  $a$ x $A$")));
  assert.ok(Result.isFailure(result));
  const error = result.failure as unknown as { committed: boolean; offset: number };
  assert.equal(error.committed, true);
  assert.equal(error.offset, 2);
});

test("dollar-quoted strings read in every string position", () => {
  assert.equal(
    format("CREATE TABLE t (a text DEFAULT $$x$$)"),
    "CREATE TABLE t (\n  a TEXT DEFAULT 'x'\n);",
  );
  assert.equal(format("CREATE VIEW v AS SELECT $q$it's$q$"), "CREATE VIEW v AS SELECT 'it''s';");
  assert.match(
    failure("CREATE FUNCTION f() RETURNS int LANGUAGE sql SET search_path TO $x$ AS $y$"),
    /closing \$x\$/,
  );
});

test("a$b stays one identifier", () => {
  fixedPoint("CREATE FUNCTION a$b() RETURNS INTEGER LANGUAGE sql AS $$SELECT 1$$");
});

test("a minimal function is a fixed point", () => {
  fixedPoint("CREATE FUNCTION f() RETURNS INTEGER LANGUAGE sql AS $$SELECT 1$$");
  fixedPoint(
    "create or replace function s.F(a int, b text default 'x') returns int language plpgsql as $f$ begin return 1; end $f$",
    "CREATE OR REPLACE FUNCTION s.f(a INTEGER, b TEXT DEFAULT 'x') RETURNS INTEGER LANGUAGE plpgsql AS $f$ begin return 1; end $f$",
  );
  assert.deepEqual(createFunction.decode, createFunction.decode);
});

test("every option spelling is kept and options come in any order", () => {
  fixedPoint(
    "CREATE FUNCTION f(integer) RETURNS integer AS $$SELECT $1$$ LANGUAGE 'sql' IMMUTABLE STRICT EXTERNAL SECURITY DEFINER PARALLEL SAFE COST 10 SET search_path = app, 'x y'",
    "CREATE FUNCTION f(INTEGER) RETURNS INTEGER AS $$SELECT $1$$ LANGUAGE 'sql' IMMUTABLE STRICT EXTERNAL SECURITY DEFINER PARALLEL SAFE COST 10 SET search_path = app, 'x y'",
  );
  for (const option of [
    "STABLE",
    "VOLATILE",
    "RETURNS NULL ON NULL INPUT",
    "CALLED ON NULL INPUT",
    "SECURITY INVOKER",
    "EXTERNAL SECURITY INVOKER",
    "SECURITY DEFINER",
    "PARALLEL RESTRICTED",
    "PARALLEL UNSAFE",
    "COST 0.5",
    "SET search_path TO app, public",
    "SET search_path TO ''",
    'SET search_path TO "App"',
  ]) {
    fixedPoint(
      `CREATE FUNCTION f() RETURNS integer LANGUAGE sql ${option} AS $$SELECT 1$$`,
      `CREATE FUNCTION f() RETURNS INTEGER LANGUAGE sql ${option} AS $$SELECT 1$$`,
    );
  }
  const strict = parse("CREATE FUNCTION f() RETURNS int LANGUAGE sql STRICT AS $$x$$");
  const spelled = parse(
    "CREATE FUNCTION f() RETURNS int LANGUAGE sql RETURNS NULL ON NULL INPUT AS $$x$$",
  );
  assert.notDeepEqual(strict, spelled);
});

test("SET search_path keeps TO or = as written", () => {
  assert.match(
    format("CREATE FUNCTION f() RETURNS int LANGUAGE sql SET search_path TO a AS $$x$$"),
    / TO a /,
  );
  assert.match(
    format("CREATE FUNCTION f() RETURNS int LANGUAGE sql SET search_path = a AS $$x$$"),
    / = a /,
  );
});

test("the three body quotings are kept", () => {
  fixedPoint(
    "CREATE FUNCTION f() RETURNS integer LANGUAGE sql AS 'SELECT ''x'''".replace(
      "integer",
      "INTEGER",
    ),
  );
  fixedPoint("CREATE FUNCTION f() RETURNS INTEGER LANGUAGE sql AS E'SELECT \\'x\\'\\n'");
  fixedPoint("CREATE FUNCTION f() RETURNS INTEGER LANGUAGE sql AS $_$SELECT 1$_$");
  const [statement] = parse("CREATE FUNCTION f() RETURNS int LANGUAGE sql AS E'a'");
  assert.deepEqual((statement as unknown as { options: unknown[] }).options.at(-1), {
    _tag: "As",
    body: { quoting: "escape", text: "a" },
  });
});

test("CRLF in a body is kept", () => {
  const sql = "CREATE FUNCTION f() RETURNS INTEGER LANGUAGE sql AS $$a\r\nb\r\n$$";
  assert.equal(format(sql), `${sql};`);
  assert.match(format(`${sql.replaceAll("\r\n", "\n")}`), /a\nb\n/);
});

test("arguments keep their modes, names and defaults", () => {
  fixedPoint(
    "CREATE FUNCTION f(IN a integer, OUT b text, INOUT c numeric(10, 2) = 1, d timestamp with time zone DEFAULT now(), double precision, e integer[]) LANGUAGE sql AS $$x$$",
    "CREATE FUNCTION f(IN a INTEGER, OUT b TEXT, INOUT c NUMERIC(10, 2) = 1, d TIMESTAMP WITH TIME ZONE DEFAULT now(), DOUBLE PRECISION, e INTEGER[]) LANGUAGE sql AS $$x$$",
  );
  const [statement] = parse(
    "CREATE FUNCTION f(date date, name text, integer) RETURNS int LANGUAGE sql AS $$x$$",
  );
  assert.deepEqual((statement as unknown as { arguments: unknown[] }).arguments, [
    { name: "date", type: { name: "date" } },
    { name: "name", type: { name: "text" } },
    { type: { name: "integer" } },
  ]);
  fixedPoint(
    "CREATE FUNCTION f(IN OUT a integer) LANGUAGE sql AS $$x$$",
    "CREATE FUNCTION f(IN OUT a INTEGER) LANGUAGE sql AS $$x$$",
  );
});

test("results: type, SETOF, TABLE, void, trigger and record with OUT arguments", () => {
  for (const [result, expected] of [
    ["RETURNS void", "RETURNS VOID"],
    ["RETURNS SETOF integer", "RETURNS SETOF INTEGER"],
    ["RETURNS integer[]", "RETURNS INTEGER[]"],
    ["RETURNS TABLE (a integer, b text)", "RETURNS TABLE (a INTEGER, b TEXT)"],
  ] as const) {
    fixedPoint(
      `CREATE FUNCTION f() ${result} LANGUAGE sql AS $$x$$`,
      `CREATE FUNCTION f() ${expected} LANGUAGE sql AS $$x$$`,
    );
  }
  fixedPoint(
    "CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $$x$$",
    "CREATE FUNCTION f() RETURNS TRIGGER LANGUAGE plpgsql AS $$x$$",
  );
  fixedPoint(
    "CREATE FUNCTION f(OUT a integer, OUT b text) RETURNS record LANGUAGE sql AS $$x$$",
    "CREATE FUNCTION f(OUT a INTEGER, OUT b TEXT) RETURNS RECORD LANGUAGE sql AS $$x$$",
  );
  fixedPoint(
    "CREATE FUNCTION f(OUT a integer) LANGUAGE sql AS $$x$$",
    "CREATE FUNCTION f(OUT a INTEGER) LANGUAGE sql AS $$x$$",
  );
  fixedPoint(
    "CREATE FUNCTION f() RETURNS SETOF integer ROWS 10 LANGUAGE sql AS $$x$$",
    "CREATE FUNCTION f() RETURNS SETOF INTEGER ROWS 10 LANGUAGE sql AS $$x$$",
  );
});

test("a repeated option is ConflictingFunctionOptions", () => {
  const head = "CREATE FUNCTION f() RETURNS int";
  for (const tail of [
    "LANGUAGE sql LANGUAGE plpgsql AS $$x$$",
    "LANGUAGE sql IMMUTABLE VOLATILE AS $$x$$",
    "LANGUAGE sql STRICT CALLED ON NULL INPUT AS $$x$$",
    "LANGUAGE sql SECURITY DEFINER EXTERNAL SECURITY INVOKER AS $$x$$",
    "LANGUAGE sql PARALLEL SAFE PARALLEL UNSAFE AS $$x$$",
    "LANGUAGE sql COST 1 COST 2 AS $$x$$",
    "LANGUAGE sql SET search_path TO a SET search_path TO b AS $$x$$",
    "LANGUAGE sql AS $$x$$ AS $$y$$",
  ]) {
    assert.match(failure(`${head} ${tail}`), /ConflictingFunctionOptions/, tail);
  }
  assert.match(
    failure("CREATE FUNCTION f() RETURNS SETOF int LANGUAGE sql ROWS 1 ROWS 2 AS $$x$$"),
    /ConflictingFunctionOptions/,
  );
});

test("required parts and result checks", () => {
  assert.match(failure("CREATE FUNCTION f() RETURNS int AS $$x$$"), /LANGUAGE/);
  assert.match(failure("CREATE FUNCTION f() RETURNS int LANGUAGE sql"), /AS/);
  assert.match(failure("CREATE FUNCTION f() LANGUAGE sql AS $$x$$"), /RETURNS/);
  assert.match(
    failure("CREATE FUNCTION f() RETURNS int LANGUAGE sql ROWS 5 AS $$x$$"),
    /set-returning/,
  );
  assert.match(
    failure("CREATE FUNCTION f() RETURNS trigger LANGUAGE sql AS $$x$$"),
    /InvalidFunctionResult/,
  );
  assert.match(
    failure("CREATE FUNCTION f() RETURNS record LANGUAGE sql AS $$x$$"),
    /InvalidFunctionResult/,
  );
});

test("excluded forms are rejected by name as not supported yet", () => {
  const sql = (middle: string) => `CREATE FUNCTION f(${middle}`;
  const tail = "LANGUAGE sql AS $$x$$";
  const cases: readonly (readonly [string, RegExp])[] = [
    [`${sql(") RETURNS int LANGUAGE c AS $$x$$")}`, /LANGUAGE c is not supported yet/],
    [`${sql(") RETURNS int LANGUAGE plpython3u AS $$x$$")}`, /plpython3u/],
    [sql(`IN VARIADIC a integer[]) RETURNS int ${tail}`), /VARIADIC/],
    [sql(`a anyelement) RETURNS int ${tail}`), /pseudo-type anyelement is not supported yet/],
    [sql(`a anyarray) RETURNS int ${tail}`), /anyarray/],
    [sql(`) RETURNS anyelement ${tail}`), /anyelement/],
    [sql(`) RETURNS event_trigger ${tail}`), /event_trigger/],
    [sql(`a record) RETURNS int ${tail}`), /record as an argument type is not supported yet/],
    [sql(`a t%ROWTYPE) RETURNS int ${tail}`), /table.column before %TYPE/],
    [sql(`) RETURNS c%TYPE ${tail}`), /table.column before %TYPE/],
    [sql(`) RETURNS d.s.t.c%TYPE ${tail}`), /cross-database references are not implemented/],
    [sql(`) RETURNS e.d.s.t.c%TYPE ${tail}`), /too many dotted names/],
    [sql(`a t.c%TYPE[]) RETURNS int ${tail}`), /Expected , or \)|Expected/],
    [sql(`) RETURNS select ${tail}`), /Expected type name/],
    [sql(`) RETURNS int WINDOW ${tail}`), /WINDOW is not supported yet/],
    [sql(`) RETURNS int LEAKPROOF ${tail}`), /LEAKPROOF is not supported yet/],
    [sql(`) RETURNS int NOT LEAKPROOF ${tail}`), /LEAKPROOF is not supported yet/],
    [sql(`) RETURNS int SUPPORT g ${tail}`), /SUPPORT is not supported yet/],
    [sql(`) RETURNS int TRANSFORM FOR TYPE int ${tail}`), /TRANSFORM is not supported yet/],
    [
      sql(`) RETURNS int SET work_mem = 1 ${tail}`),
      /parameter other than search_path is not supported yet/,
    ],
    [
      sql(`) RETURNS int SET search_path FROM CURRENT ${tail}`),
      /FROM CURRENT is not supported yet/,
    ],
    [
      sql(`) RETURNS int SET search_path = DEFAULT ${tail}`),
      /search_path = DEFAULT is not supported yet/,
    ],
    [
      sql(`) RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; END`),
      /BEGIN ATOMIC bodies is not supported yet/,
    ],
    [
      sql(`) RETURNS int LANGUAGE plpgsql RETURN 1`),
      /inline SQL function body only valid for language SQL/,
    ],
    [sql(`) RETURNS int LANGUAGE sql AS 'x' RETURN 1`), /duplicate function body specified/],
    [sql(`) RETURNS int LANGUAGE c AS 'obj', 'sym'`), /LANGUAGE c/],
    [sql(`) RETURNS int LANGUAGE sql AS 'obj', 'sym'`), /link_symbol' is not supported yet/],
    ["CREATE PROCEDURE p() LANGUAGE sql AS $$x$$", /CREATE PROCEDURE is not supported yet/],
    ["CREATE OR REPLACE PROCEDURE p() LANGUAGE sql AS $$x$$", /CREATE PROCEDURE/],
    ["CREATE AGGREGATE a(int) (SFUNC = f, STYPE = int)", /CREATE AGGREGATE is not supported yet/],
    [
      "CREATE EVENT TRIGGER t ON ddl_command_start EXECUTE FUNCTION f()",
      /CREATE EVENT TRIGGER is not supported yet/,
    ],
    ["DROP FUNCTION f()", /DROP FUNCTION without RESTRICT is not supported yet/],
    ["ALTER FUNCTION f() OWNER TO me", /SEQUENCE, TABLE or TYPE/],
  ];
  for (const [source, pattern] of cases) {
    assert.match(failure(source), pattern, source);
  }
});

test("the statement alternatives list FUNCTION", () => {
  assert.match(
    failure("CREATE FOO x"),
    /FUNCTION, INDEX, SCHEMA, SEQUENCE, TABLE, TRIGGER, TYPE or VIEW/,
  );
});

test("toDatabaseSchema needs the schema of a function to be declared", () => {
  const result = Effect.runSync(
    Effect.result(
      toDatabaseSchema(parse("CREATE FUNCTION app.f() RETURNS int LANGUAGE sql AS $$SELECT 1$$")),
    ),
  );
  assert.ok(Result.isFailure(result));
  assert.ok(
    result.failure.diagnostics.some(
      (item) => item.code === "UndeclaredNamespace" && /app\.f/.test(item.message),
    ),
  );
});

test("NameTooLong applies to function and argument names", () => {
  const long = "a".repeat(64);
  const result = Effect.runSync(
    Effect.result(
      toDatabaseSchema(
        parse(`CREATE FUNCTION ${long}(${long} int) RETURNS int LANGUAGE sql AS $$x$$`),
      ),
    ),
  );
  assert.ok(Result.isFailure(result));
  assert.equal(result.failure.diagnostics.filter((item) => item.code === "NameTooLong").length, 2);
});
