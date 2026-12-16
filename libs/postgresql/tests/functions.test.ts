// ADR 0023 Decisions 1, 3 and 4: the model of CREATE FUNCTION, its bodies, the way
// fromDatabaseSchema writes functions and the round trip between them.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseFunction, DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema, schema, toDatabaseSchema } from "../src/index.ts";
import { canonicalDecimal, dollarTagFor, orderFunctions } from "../src/model/functions.ts";
import { trivia } from "../src/tokens.ts";

const schemaDocument = document(schema, trivia);

const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));
const convert = (sql: string): DatabaseSchema => Effect.runSync(toDatabaseSchema(parse(sql)));
const functionsOf = (sql: string): readonly DatabaseFunction[] => convert(sql).functions ?? [];
const only = (sql: string): DatabaseFunction => {
  const found = functionsOf(sql);
  assert.equal(found.length, 1);
  return found[0]!;
};
const codes = (sql: string): string[] => {
  const result = Effect.runSync(Effect.result(toDatabaseSchema(parse(sql))));
  assert.ok(Result.isFailure(result), `${sql} maps to a model`);
  return result.failure.diagnostics.map((item) => item.code);
};
const write = (model: DatabaseSchema): string =>
  Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(JSON.parse(JSON.stringify(model))), schemaDocument.encode),
  );
const writeFrom = (sql: string): string => write(convert(sql));
const refusal = (model: DatabaseSchema): string => {
  const result = Effect.runSync(Effect.result(fromDatabaseSchema(model)));
  assert.ok(Result.isFailure(result), "the model is refused");
  return (result.failure as Error).message;
};

const sql1 = "LANGUAGE sql AS 'SELECT 1'";

test("a function maps to its signature and a definition without defaults", () => {
  const fn = only(`CREATE FUNCTION f(a integer, b text) RETURNS integer ${sql1}`);
  assert.deepEqual(fn, {
    definition: {
      arguments: [
        { name: "a", type: { name: "integer" } },
        { name: "b", type: { name: "text" } },
      ],
      body: "SELECT 1",
      language: "sql",
      returns: { type: { name: "integer" } },
    },
    identity: { name: "f", schema: "public" },
    name: "f",
    signature: [{ name: "integer" }, { name: "text" }],
  });
  assert.deepEqual(Object.keys(fn.definition), ["arguments", "language", "returns", "body"]);
});

test("a function without arguments keeps an empty argument list", () => {
  const fn = only("CREATE FUNCTION f() RETURNS void LANGUAGE sql AS ''");
  assert.deepEqual(fn.definition["arguments"], []);
  assert.deepEqual(fn.signature, []);
  assert.deepEqual(fn.definition["returns"], { type: { name: "void" } });
});

test("attributes are kept unless they equal PostgreSQL's defaults", () => {
  const defaults = only(
    `CREATE FUNCTION f() RETURNS integer ${sql1} VOLATILE CALLED ON NULL INPUT SECURITY INVOKER PARALLEL UNSAFE COST 100.0`,
  );
  assert.deepEqual(Object.keys(defaults.definition), ["arguments", "language", "returns", "body"]);
  const fn = only(
    `CREATE FUNCTION f() RETURNS integer ${sql1} STABLE RETURNS NULL ON NULL INPUT EXTERNAL SECURITY DEFINER PARALLEL RESTRICTED COST 0.50 SET search_path = a`,
  );
  assert.deepEqual(fn.definition, {
    arguments: [],
    body: "SELECT 1",
    cost: "0.5",
    language: "sql",
    parallel: "restricted",
    returns: { type: { name: "integer" } },
    security: "definer",
    set: { search_path: "a" },
    strict: true,
    volatility: "stable",
  });
  assert.equal(
    only(`CREATE FUNCTION f() RETURNS integer ${sql1} IMMUTABLE PARALLEL SAFE`).definition[
      "volatility"
    ],
    "immutable",
  );
});

test("rows applies to set-returning functions and is omitted at 1000", () => {
  const rows = (options: string) =>
    only(`CREATE FUNCTION f() RETURNS SETOF integer ${sql1} ${options}`).definition;
  assert.equal(rows("ROWS 1000.0")["rows"], undefined);
  assert.equal(rows("ROWS 5")["rows"], "5");
  assert.deepEqual(rows("")["returns"], { setOf: true, type: { name: "integer" } });
  assert.equal(rows("ROWS 1e3")["rows"], undefined);
});

test("COST and ROWS must be positive numbers", () => {
  assert.deepEqual(codes(`CREATE FUNCTION f() RETURNS integer ${sql1} COST 0`), [
    "InvalidFunctionOptions",
  ]);
  assert.deepEqual(codes(`CREATE FUNCTION f() RETURNS SETOF integer ${sql1} ROWS 0.0`), [
    "InvalidFunctionOptions",
  ]);
});

test("canonicalDecimal gives one spelling per number", () => {
  const cases: [string, string | undefined][] = [
    ["100", "100"],
    ["100.0", "100"],
    ["0100.50", "100.5"],
    [".5", "0.5"],
    ["5.", "5"],
    ["1e2", "100"],
    ["25e-1", "2.5"],
    ["1.5E+3", "1500"],
    ["0.000", "0"],
    ["0e5", "0"],
    ["1e-3", "0.001"],
    ["", undefined],
    [".", undefined],
    ["1e999", undefined],
  ];
  for (const [text, expected] of cases) {
    assert.equal(canonicalDecimal(text), expected, text);
  }
});

test("OUT and TABLE columns are not in the signature; the result is derived", () => {
  const one = only("CREATE FUNCTION f(a integer, OUT x text) LANGUAGE sql AS 'SELECT 1'");
  assert.deepEqual(one.signature, [{ name: "integer" }]);
  assert.deepEqual(one.definition["returns"], { type: { name: "text" } });
  assert.deepEqual(one.definition["arguments"], [
    { name: "a", type: { name: "integer" } },
    { mode: "out", name: "x", type: { name: "text" } },
  ]);
  const several = only("CREATE FUNCTION f(OUT x text, OUT y integer) LANGUAGE sql AS 'SELECT 1'");
  assert.deepEqual(several.definition["returns"], { type: { name: "record" } });
  assert.deepEqual(several.signature, []);
  const inout = only("CREATE FUNCTION f(INOUT a bigint) LANGUAGE sql AS 'SELECT 1'");
  assert.deepEqual(inout.signature, [{ name: "bigint" }]);
  assert.deepEqual(inout.definition["returns"], { type: { name: "bigint" } });
  assert.deepEqual(
    only("CREATE FUNCTION f(IN OUT a bigint) LANGUAGE sql AS 'SELECT 1'").definition["arguments"],
    [{ mode: "inout", name: "a", type: { name: "bigint" } }],
  );
  const table = only(
    "CREATE FUNCTION f(a integer) RETURNS TABLE (x integer, y text) LANGUAGE sql AS 'SELECT 1, 2'",
  );
  assert.deepEqual(table.signature, [{ name: "integer" }]);
  assert.deepEqual(table.definition["returns"], {
    table: [
      { name: "x", type: { name: "integer" } },
      { name: "y", type: { name: "text" } },
    ],
  });
  const record = only(
    "CREATE FUNCTION f(OUT x text, OUT y integer) RETURNS SETOF record LANGUAGE sql AS 'SELECT 1'",
  );
  assert.deepEqual(record.definition["returns"], { setOf: true, type: { name: "record" } });
});

test("an explicit result must match the OUT arguments", () => {
  assert.deepEqual(codes("CREATE FUNCTION f(OUT x text) RETURNS integer LANGUAGE sql AS 'x'"), [
    "InvalidFunctionResult",
  ]);
  assert.equal(
    functionsOf("CREATE FUNCTION f(OUT x text) RETURNS text LANGUAGE sql AS 'x'").length,
    1,
  );
});

test("argument defaults follow PostgreSQL's rules and keep the expression", () => {
  const fn = only(
    "CREATE FUNCTION f(a integer DEFAULT 1 + 2, b text = 'x') RETURNS integer LANGUAGE sql AS 'x'",
  );
  const args = fn.definition["arguments"] as { default?: { _tag: string } }[];
  assert.equal(args[0]!.default!._tag, "BinaryExpression");
  assert.equal(args[1]!.default!._tag, "StringLiteral");
  assert.deepEqual(
    codes("CREATE FUNCTION f(a integer DEFAULT 1, b integer) RETURNS integer LANGUAGE sql AS 'x'"),
    ["InvalidFunctionArguments"],
  );
  assert.deepEqual(codes("CREATE FUNCTION f(OUT a integer DEFAULT 1) LANGUAGE sql AS 'x'"), [
    "InvalidFunctionArguments",
  ]);
});

test("types are the column data type without modifiers or array sizes", () => {
  const fn = only(
    "CREATE FUNCTION f(a varchar(10), b numeric(8, 2), c integer[3][], d float(10), e timestamp(3) with time zone) RETURNS char(5) LANGUAGE sql AS 'x'",
  );
  assert.deepEqual(fn.signature, [
    { name: "character varying" },
    { name: "numeric" },
    { dimensions: 1, name: "integer" },
    { name: "real" },
    { name: "timestamp with time zone" },
  ]);
  assert.deepEqual(fn.definition["returns"], { type: { name: "character" } });
  assert.deepEqual(codes("CREATE FUNCTION f(a numeric(0)) RETURNS integer LANGUAGE sql AS 'x'"), [
    "InvalidDataType",
  ]);
});

test("overloads are separate functions; a signature repeat is a duplicate", () => {
  const found = functionsOf(`
    CREATE FUNCTION f(integer) RETURNS integer ${sql1};
    CREATE FUNCTION f(text) RETURNS integer ${sql1};
    CREATE FUNCTION f(INOUT bigint) ${sql1};
    CREATE FUNCTION f(integer, integer) RETURNS integer ${sql1};
    CREATE FUNCTION f(integer[]) RETURNS integer ${sql1}`);
  assert.equal(found.length, 5);
  assert.equal(new Set(found.map((fn) => JSON.stringify(fn.signature))).size, 5);
  assert.deepEqual(
    codes(`CREATE FUNCTION f(a integer) RETURNS integer ${sql1};
      CREATE FUNCTION f(b integer, OUT c text) ${sql1}`),
    ["DuplicateFunction"],
  );
  assert.deepEqual(
    codes(`CREATE FUNCTION f(a integer) RETURNS integer ${sql1};
      CREATE FUNCTION f(a integer) RETURNS integer ${sql1}`),
    ["DuplicateFunction"],
  );
});

test("a function and a relation can share a name", () => {
  const model = convert(`CREATE TABLE f (a integer); CREATE FUNCTION f() RETURNS integer ${sql1}`);
  assert.equal(model.tables.length, 1);
  assert.equal(model.functions!.length, 1);
});

test("OR REPLACE replaces a function in a schema file, a plain CREATE is a duplicate", () => {
  const first = `CREATE FUNCTION f(a integer) RETURNS integer ${sql1}`;
  assert.equal(
    functionsOf(`${first}; CREATE OR REPLACE FUNCTION f(a integer) RETURNS integer ${sql1}`).length,
    1,
  );
  assert.equal(
    functionsOf(
      `CREATE OR REPLACE FUNCTION f(a integer) RETURNS integer ${sql1}; CREATE OR REPLACE FUNCTION public.f(a integer) RETURNS integer LANGUAGE 'sql' AS $$SELECT 1$$`,
    ).length,
    1,
  );
  const replaced = only(
    `${first}; CREATE OR REPLACE FUNCTION f(a integer) RETURNS integer LANGUAGE sql AS 'SELECT 2'`,
  );
  assert.equal(replaced.definition["body"], "SELECT 2");
  assert.equal(
    only(`${first}; CREATE OR REPLACE FUNCTION f(a integer) RETURNS integer ${sql1} STABLE`)
      .definition["volatility"],
    "stable",
  );
  // PostgreSQL still refuses what it cannot replace in place.
  assert.deepEqual(
    codes(`${first}; CREATE OR REPLACE FUNCTION f(a integer) RETURNS text ${sql1}`),
    ["InvalidFunctionReplacement"],
  );
  // Without OR REPLACE on the second declaration an identical copy is still a duplicate.
  assert.deepEqual(codes(`${first}; ${first}`), ["DuplicateFunction"]);
  assert.deepEqual(
    codes(`CREATE OR REPLACE FUNCTION f(a integer) RETURNS integer ${sql1}; ${first}`),
    ["DuplicateFunction"],
  );
});

test("the schema of a function must be declared", () => {
  assert.deepEqual(codes(`CREATE FUNCTION nope.f() RETURNS integer ${sql1}`), [
    "UndeclaredNamespace",
  ]);
  assert.equal(
    functionsOf(`CREATE SCHEMA app; CREATE FUNCTION app.f() RETURNS integer ${sql1}`).length,
    1,
  );
});

test("search_path is stored as PostgreSQL stores it", () => {
  const path = (value: string) =>
    (
      only(`CREATE FUNCTION f() RETURNS integer ${sql1} SET search_path ${value}`).definition[
        "set"
      ] as { search_path: string }
    ).search_path;
  assert.equal(path("TO app, public"), "app, public");
  assert.equal(path("= 'app', 'public'"), "app, public");
  assert.equal(path("TO APP"), "app");
  assert.equal(path(`TO "App", 'x y', "$user"`), '"App", "x y", "$user"');
  assert.equal(path("TO ''"), '""');
  assert.equal(path("TO 'Mixed'"), '"Mixed"');
  assert.equal(path("TO 1"), "1");
});

test("bodies decode to the value of the string constant", () => {
  const body = (text: string) =>
    only(`CREATE FUNCTION f() RETURNS text LANGUAGE sql AS ${text}`).definition["body"];
  assert.equal(body("$$ a 'x'\r\n $$"), " a 'x'\r\n ");
  assert.equal(body("$f$\n$$ x $$\n$f$"), "\n$$ x $$\n");
  assert.equal(body("'it''''s'"), "it''s");
  assert.equal(body("'a\\nb'"), "a\\nb");
  assert.equal(body("E'a\\nb\\\\ \\'c\\'\\x41\\u00e9'"), "a\nb\\ 'c'Aé");
  assert.equal(body("E'it''s'"), "it's");
  assert.equal(body("''"), "");
  assert.equal(body("'  \n  '"), "  \n  ");
  // The quoting and the tag are not part of the model.
  assert.equal(body("$a$x$a$"), body("'x'"));
  assert.deepEqual(codes("CREATE FUNCTION f() RETURNS text LANGUAGE sql AS E'\\xff'"), [
    "InvalidFunctionBody",
  ]);
});

test("the dollar tag is the first delimiter that the body cannot close early", () => {
  assert.equal(dollarTagFor(""), "");
  assert.equal(dollarTagFor("SELECT 1"), "");
  assert.equal(dollarTagFor("a $ b"), "");
  assert.equal(dollarTagFor("a $$ b"), "function");
  assert.equal(dollarTagFor("x$"), "function");
  assert.equal(dollarTagFor("$function"), "");
  assert.equal(dollarTagFor("$$ $function$"), "function1");
  assert.equal(dollarTagFor("$$ $function$ $function1$"), "function2");
  assert.equal(dollarTagFor("$$ $function$ $function1$ $function2$ x$"), "function3");
});

test("functions are written in pg_dump clause order with a dollar-quoted body", () => {
  assert.equal(
    writeFrom(
      `CREATE FUNCTION f(a integer DEFAULT 1, OUT b text) STABLE STRICT SECURITY DEFINER PARALLEL SAFE COST 2 SET search_path = a, "B", '' LANGUAGE plpgsql AS E'BEGIN\\nEND'`,
    ),
    `CREATE FUNCTION public.f(a INTEGER DEFAULT 1, OUT b TEXT) RETURNS TEXT LANGUAGE plpgsql STABLE PARALLEL SAFE STRICT SECURITY DEFINER COST 2 SET search_path TO a, "B", '' AS $$BEGIN
END$$;`,
  );
  assert.equal(
    writeFrom("CREATE FUNCTION f() RETURNS TABLE (a integer) LANGUAGE sql ROWS 3 AS 'x'"),
    "CREATE FUNCTION public.f() RETURNS TABLE (a INTEGER) LANGUAGE sql ROWS 3 AS $$x$$;",
  );
});

test("a written function parses back to the same model", () => {
  const sources = [
    `CREATE FUNCTION f(a varchar(3), b integer[]) RETURNS SETOF text ${sql1} IMMUTABLE ROWS 7`,
    `CREATE FUNCTION f(OUT a integer, OUT b text) ${sql1}`,
    `CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS 'begin end'`,
    `CREATE FUNCTION f(a integer DEFAULT now()::integer) RETURNS integer ${sql1}`,
    `CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql AS $f$ a $$ b $f$`,
  ];
  for (const sql of sources) {
    const model = convert(sql);
    const again = convert(write(model));
    assert.deepEqual(again, JSON.parse(JSON.stringify(model)), sql);
  }
});

test("bodies containing delimiters round-trip", () => {
  const bodies = [
    "SELECT 1",
    "a $$ b",
    "x$",
    "$$ $function$",
    "$$ $function$ $function1$",
    "line\r\nbreak\r\n",
    "\n\n  indented \t\n",
    "it's \\n 'quoted'",
    "$1 and $a$ and $",
    "-- comment\n/* block */",
  ];
  for (const text of bodies) {
    const model: DatabaseSchema = {
      functions: [
        {
          definition: {
            arguments: [],
            body: text,
            language: "sql",
            returns: { type: { name: "text" } },
          },
          identity: { name: "f", schema: "public" },
          name: "f",
          signature: [],
        },
      ],
      namespaces: [
        {
          identity: { name: "public" },
          name: "public",
          options: { "postgresql:predefined": true },
        },
      ],
      tables: [],
    };
    const sql = write(model);
    assert.equal(convert(sql).functions![0]!.definition["body"], text, JSON.stringify(text));
  }
});

test("functions come after namespaces and sequences, before tables, after their default calls", () => {
  // A document declares a function before its callers; a model can list them in any order.
  const declared = convert(`
    CREATE SCHEMA app;
    CREATE TABLE app.t (a integer DEFAULT 1);
    CREATE SEQUENCE app.s;
    CREATE FUNCTION app.h() RETURNS integer ${sql1};
    CREATE FUNCTION app.g(a integer DEFAULT app.h()) RETURNS integer ${sql1};
    CREATE FUNCTION app.i(a integer DEFAULT app.g()) RETURNS integer ${sql1}`);
  const [h, g, i] = declared.functions!;
  const sql = write({ ...declared, functions: [i!, g!, h!] });
  const at = (text: string) => sql.indexOf(text);
  assert.ok(at("CREATE SCHEMA app") < at("CREATE SEQUENCE app.s"));
  assert.ok(at("CREATE SEQUENCE app.s") < at("FUNCTION app.h"));
  assert.ok(at("FUNCTION app.h") < at("FUNCTION app.g"));
  assert.ok(at("FUNCTION app.g") < at("FUNCTION app.i"));
  assert.ok(at("FUNCTION app.i") < at("CREATE TABLE app.t"));
});

test("orderFunctions keeps declaration order without default calls and refuses cycles", () => {
  const model = convert(`
    CREATE FUNCTION b() RETURNS integer ${sql1};
    CREATE FUNCTION a() RETURNS integer ${sql1}`);
  assert.deepEqual(
    orderFunctions(model.functions!)!.map((fn) => fn.name),
    ["b", "a"],
  );
  const calls = (name: string) => ({
    arguments: [
      {
        default: {
          _tag: "FunctionCall",
          arguments: [],
          name,
          schema: "public",
        },
        type: { name: "integer" },
      },
    ],
  });
  const [h, g] = functionsOf(`
    CREATE FUNCTION h() RETURNS integer ${sql1};
    CREATE FUNCTION g(x integer DEFAULT h()) RETURNS integer ${sql1}`) as [
    DatabaseFunction,
    DatabaseFunction,
  ];
  const cyclic: DatabaseFunction = {
    ...h,
    definition: { ...h.definition, ...calls("g") },
    signature: [{ name: "integer" }],
  };
  assert.equal(orderFunctions([cyclic, g]), undefined);
  assert.match(
    refusal({
      functions: [cyclic, g],
      namespaces: [
        {
          identity: { name: "public" },
          name: "public",
          options: { "postgresql:predefined": true },
        },
      ],
      tables: [],
    }),
    /cycle/,
  );
});

test("fromDatabaseSchema refuses a function it cannot write, by name", () => {
  const base = only(`CREATE FUNCTION f(a integer) RETURNS integer ${sql1}`);
  const model = (fn: DatabaseFunction): DatabaseSchema => ({
    functions: [fn],
    namespaces: [
      { identity: { name: "public" }, name: "public", options: { "postgresql:predefined": true } },
    ],
    tables: [],
  });
  const definition = (extra: Record<string, unknown>) =>
    ({ ...base, definition: { ...base.definition, ...extra } }) as unknown as DatabaseFunction;
  assert.match(refusal(model(definition({ language: "c" }))), /Function public\.f.*language/);
  assert.match(refusal(model(definition({ volatility: "volatile" }))), /volatility/);
  assert.match(refusal(model(definition({ extra: 1 }))), /unsupported by PostgreSQL: extra/);
  assert.match(refusal(model(definition({ cost: "1.50" }))), /canonical decimal/);
  assert.match(refusal(model(definition({ body: 1 }))), /non-text body/);
  assert.match(
    refusal(model({ ...base, identity: { name: "f", schema: "other" } })),
    /undeclared namespace other/,
  );
  assert.match(
    refusal(model({ ...base, signature: [{ name: "text" }] })),
    /does not represent as given/,
  );
  assert.match(
    refusal({ ...model(base), functions: "x" as unknown as readonly DatabaseFunction[] }),
    /malformed functions/,
  );
});

// ADR 0023 Decision 3, "Replacement in the migration replay": the envelope marks a migration.
const migration = (...bodies: string[]): string =>
  bodies.map((body) => `BEGIN;\n${body};\nCOMMIT;`).join("\n");
const created = "CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql AS 'SELECT 1'";

test("an in-place OR REPLACE in a later enveloped document replaces the function", () => {
  const sql = migration(
    created,
    "CREATE OR REPLACE FUNCTION f(a integer) RETURNS integer LANGUAGE sql AS 'SELECT 2'",
  );
  const found = functionsOf(sql);
  assert.equal(found.length, 1);
  assert.equal(found[0]!.definition["body"], "SELECT 2");
});

test("an OR REPLACE that changes the result is InvalidFunctionReplacement", () => {
  const sql = migration(
    created,
    "CREATE OR REPLACE FUNCTION f(a integer) RETURNS text LANGUAGE sql AS 'SELECT 1'",
  );
  assert.deepEqual(codes(sql), ["InvalidFunctionReplacement"]);
});

test("a plain CREATE of an existing key is DuplicateFunction, enveloped or not", () => {
  assert.deepEqual(codes(migration(created, created)), ["DuplicateFunction"]);
  assert.deepEqual(codes(`${created}; ${created}`), ["DuplicateFunction"]);
});

test("a different OR REPLACE without an envelope replaces the function", () => {
  const found = functionsOf(
    `${created}; CREATE OR REPLACE FUNCTION f(a integer) RETURNS integer LANGUAGE sql AS 'SELECT 2'`,
  );
  assert.equal(found.length, 1);
  assert.equal(found[0]!.definition["body"], "SELECT 2");
});
