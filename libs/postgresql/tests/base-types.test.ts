// ADR 0057 Decision 5.6: base types, completing a shell type, with their functions checked by
// signature. The functions are declared with `DECLARE EXTERNAL FUNCTION`, which accepts the
// pseudo-types they need. The native checks of the same facts are in `native/base-types.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseSchema, SchemaDiffError } from "@uncutsql/core";

import { fromDatabaseSchema, schema, toDatabaseSchema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";
import { modelOf, script, upMigration } from "./workflow.ts";

const schemaDocument = document(schema, trivia);
const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));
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

const byName = (value: DatabaseSchema) =>
  value.types?.toSorted((left, right) => left.name.localeCompare(right.name));

/** The shell type and the functions the properties name, in a schema the document does not manage. */
const setup = `CREATE TYPE bt;
DECLARE EXTERNAL FUNCTION ext.bt_in(cstring) RETURNS bt;
DECLARE EXTERNAL FUNCTION ext.bt_in3(cstring, oid, integer) RETURNS bt;
DECLARE EXTERNAL FUNCTION ext.bt_out(bt) RETURNS cstring;
DECLARE EXTERNAL FUNCTION ext.bt_recv(internal) RETURNS bt;
DECLARE EXTERNAL FUNCTION ext.bt_send(bt) RETURNS bytea;
DECLARE EXTERNAL FUNCTION ext.bt_an(internal) RETURNS boolean;
DECLARE EXTERNAL FUNCTION ext.bt_tin(cstring[]) RETURNS integer;
DECLARE EXTERNAL FUNCTION ext.bt_tout(integer) RETURNS cstring;
DECLARE EXTERNAL FUNCTION ext.bt_sub(internal) RETURNS internal;
`;

const everything =
  "CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out, RECEIVE = ext.bt_recv, SEND = ext.bt_send, TYPMOD_IN = ext.bt_tin, TYPMOD_OUT = ext.bt_tout, ANALYZE = ext.bt_an, SUBSCRIPT = ext.bt_sub, INTERNALLENGTH = 16, ALIGNMENT = double, STORAGE = plain, CATEGORY = 'N', PREFERRED, DEFAULT = '0', ELEMENT = integer, DELIMITER = ';', COLLATABLE);";

test("a base type round-trips with every property in canonical order", () => {
  const source = `CREATE TYPE t (INPUT = a.f, OUTPUT = g, RECEIVE = h, SEND = i, TYPMOD_IN = j, TYPMOD_OUT = k, ANALYZE = l, SUBSCRIPT = m, INTERNALLENGTH = 4, PASSEDBYVALUE, ALIGNMENT = int4, STORAGE = plain, LIKE = INTEGER, CATEGORY = 'N', PREFERRED = false, DEFAULT = '0', ELEMENT = TEXT, DELIMITER = ',', COLLATABLE);`;
  const ast = parse(source);
  assert.equal(ast[0]!._tag, "CreateBaseType");
  assert.equal(Effect.runSync(schemaDocument.encode(ast)), source);
});

test("the spellings PostgreSQL accepts read as the same property", () => {
  const written = (sql: string) => Effect.runSync(schemaDocument.encode(parse(sql)));
  assert.equal(
    written(
      "create type t (analyse = x, output = 'o', input = f, internallength = VARIABLE, passedbyvalue = on, default = none, category = 5, alignment = 'DOUBLE')",
    ),
    "CREATE TYPE t (INPUT = f, OUTPUT = o, ANALYZE = x, INTERNALLENGTH = VARIABLE, PASSEDBYVALUE, ALIGNMENT = double, CATEGORY = '5', DEFAULT = 'none');",
  );
});

test("an unknown, repeated or incomplete property is a syntax error", () => {
  for (const sql of [
    "CREATE TYPE t (INPUT = f, FOO = 1);",
    "CREATE TYPE t (INPUT = f, INPUT = g);",
    "CREATE TYPE t (INPUT = f, ANALYZE = g, ANALYSE = g);",
    "CREATE TYPE t ();",
    "CREATE TYPE t (INPUT);",
    "CREATE TYPE t (INPUT = f, INTERNALLENGTH = 1.5);",
    "CREATE TYPE t (INPUT = f, INTERNALLENGTH = foo);",
    "CREATE TYPE t (INPUT = f, PREFERRED = 2);",
    "CREATE TYPE t (INPUT = f, PREFERRED = maybe);",
  ]) {
    assert.ok(Result.isFailure(Effect.runSync(Effect.result(schemaDocument.decode(sql)))), sql);
  }
});

test("a base type completes its shell type in place, with defaults absent", () => {
  const database = model(
    `${setup}CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out, INTERNALLENGTH = VARIABLE, ALIGNMENT = int4, STORAGE = plain, CATEGORY = 'U', DELIMITER = ',', PREFERRED = false, PASSEDBYVALUE = false, COLLATABLE = off);`,
  );
  assert.equal(database.types?.length, 1);
  const [type] = database.types!;
  assert.equal(type!.kind, "base");
  assert.deepEqual(type!.definition, {
    "postgresql:input": { name: "bt_in", schema: "ext" },
    "postgresql:output": { name: "bt_out", schema: "ext" },
  });
});

test("every property that differs from its default is in the model", () => {
  const database = model(`${setup}${everything}`);
  assert.deepEqual(database.types![0]!.definition, {
    "postgresql:alignment": "double",
    "postgresql:analyze": { name: "bt_an", schema: "ext" },
    "postgresql:category": "N",
    "postgresql:collatable": true,
    "postgresql:default": "0",
    "postgresql:delimiter": ";",
    "postgresql:element": { name: "integer" },
    "postgresql:input": { name: "bt_in", schema: "ext" },
    "postgresql:internallength": 16,
    "postgresql:output": { name: "bt_out", schema: "ext" },
    "postgresql:preferred": true,
    "postgresql:receive": { name: "bt_recv", schema: "ext" },
    "postgresql:send": { name: "bt_send", schema: "ext" },
    "postgresql:subscript": { name: "bt_sub", schema: "ext" },
    "postgresql:typmod-in": { name: "bt_tin", schema: "ext" },
    "postgresql:typmod-out": { name: "bt_tout", schema: "ext" },
  });
});

test("the three-argument input and receive functions are accepted", () => {
  const database = model(
    `${setup}DECLARE EXTERNAL FUNCTION ext.r3(internal, oid, integer) RETURNS bt;
     CREATE TYPE bt (INPUT = ext.bt_in3, OUTPUT = ext.bt_out, RECEIVE = ext.r3);`,
  );
  assert.equal(database.types![0]!.kind, "base");
});

test("a built-in function that fits is named in pg_catalog", () => {
  const database = model(
    `${setup}CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out, ANALYZE = array_typanalyze, SUBSCRIPT = jsonb_subscript_handler);`,
  );
  assert.deepEqual(database.types![0]!.definition["postgresql:analyze"], {
    name: "array_typanalyze",
    schema: "pg_catalog",
  });
});

test("a base type is refused where PostgreSQL refuses it", () => {
  const cases: readonly (readonly [string, string, string])[] = [
    [
      "CREATE TYPE bt (OUTPUT = ext.bt_out)",
      "IncompatibleChange",
      "type input function must be specified",
    ],
    [
      "CREATE TYPE bt (INPUT = ext.bt_in)",
      "IncompatibleChange",
      "type output function must be specified",
    ],
    [
      "CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out, TYPMOD_OUT = ext.bt_tout)",
      "IncompatibleChange",
      "type modifier output function is useless without a type modifier input function",
    ],
    [
      "CREATE TYPE bt (INPUT = nope, OUTPUT = ext.bt_out)",
      "UndeclaredFunction",
      "function nope(cstring) does not exist",
    ],
    [
      "CREATE TYPE bt (INPUT = int4in, OUTPUT = ext.bt_out)",
      "IncompatibleChange",
      "type input function int4in must return type bt",
    ],
    [
      "CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = int4out)",
      "UndeclaredFunction",
      "function int4out(bt) does not exist",
    ],
    [
      "CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out, RECEIVE = ext.bt_in)",
      "UndeclaredFunction",
      "function ext.bt_in(internal) does not exist",
    ],
    [
      "CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out, SEND = ext.bt_out)",
      "IncompatibleChange",
      "type send function ext.bt_out must return type bytea",
    ],
    [
      "CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out, ANALYZE = ext.bt_out)",
      "UndeclaredFunction",
      "function ext.bt_out(internal) does not exist",
    ],
    [
      "CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out, TYPMOD_IN = ext.bt_tout)",
      "UndeclaredFunction",
      "function ext.bt_tout(cstring[]) does not exist",
    ],
    [
      "CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out, TYPMOD_IN = ext.bt_tin, TYPMOD_OUT = ext.bt_in)",
      "UndeclaredFunction",
      "function ext.bt_in(integer) does not exist",
    ],
    [
      "CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out, SUBSCRIPT = ext.bt_an)",
      "IncompatibleChange",
      "type subscripting function ext.bt_an must return type internal",
    ],
    [
      "CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out, ALIGNMENT = x)",
      "IncompatibleChange",
      'alignment "x" not recognized',
    ],
    [
      "CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out, STORAGE = x)",
      "IncompatibleChange",
      'storage "x" not recognized',
    ],
    [
      "CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out, CATEGORY = 'é')",
      "IncompatibleChange",
      'invalid type category "é": must be simple ASCII',
    ],
    [
      "CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out, INTERNALLENGTH = 0)",
      "IncompatibleChange",
      "invalid type internal size 0",
    ],
    [
      "CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out, INTERNALLENGTH = -5)",
      "IncompatibleChange",
      "invalid type internal size -5",
    ],
    [
      "CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out, INTERNALLENGTH = 4, STORAGE = main)",
      "IncompatibleChange",
      "fixed-size types must have storage PLAIN",
    ],
    [
      "CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out, INTERNALLENGTH = 3, PASSEDBYVALUE)",
      "IncompatibleChange",
      "internal size 3 is invalid for passed-by-value type",
    ],
    [
      "CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out, INTERNALLENGTH = 4, PASSEDBYVALUE, ALIGNMENT = char)",
      "IncompatibleChange",
      'alignment "c" is invalid for passed-by-value type of size 4',
    ],
    [
      "CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out, PASSEDBYVALUE)",
      "IncompatibleChange",
      "internal size -1 is invalid for passed-by-value type",
    ],
    [
      "CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out, ALIGNMENT = char)",
      "IncompatibleChange",
      'alignment "c" is invalid for variable-length type',
    ],
    [
      "CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out, INTERNALLENGTH = -2)",
      "IncompatibleChange",
      'alignment "i" is invalid for variable-length type',
    ],
    [
      "CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out, ELEMENT = integer)",
      "IncompatibleChange",
      "element type cannot be specified without a subscripting function",
    ],
    [
      "CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out, ELEMENT = bt, INTERNALLENGTH = 8)",
      "UndeclaredType",
      'type "bt" is only a shell',
    ],
    [
      "CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out, LIKE = bt)",
      "UndeclaredType",
      'type "bt" is only a shell',
    ],
    [
      "CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out, LIKE = nope)",
      "UndeclaredType",
      "nope",
    ],
    [
      "CREATE TYPE other (INPUT = ext.bt_in, OUTPUT = ext.bt_out)",
      "UndeclaredType",
      'type "other" does not exist',
    ],
    [
      "CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out); CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out)",
      "DuplicateType",
      'type "bt" already exists',
    ],
  ];
  for (const [sql, code, message] of cases) {
    const found = refusals(`${setup}${sql};`);
    assert.equal(found[0]![0], code, sql);
    assert.ok(found[0]![1].includes(message), `${sql}: ${found[0]![1]}`);
  }
});

test("a fixed-length type with LIKE is checked only on what is written", () => {
  assert.equal(
    model(
      `${setup}CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out, LIKE = text, ALIGNMENT = int2);`,
    ).types![0]!.kind,
    "base",
  );
  const database = model(
    `${setup}CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out, LIKE = integer, STORAGE = plain, ALIGNMENT = int4);`,
  );
  assert.equal(database.types![0]!.definition["postgresql:storage"], "plain");
  assert.equal(database.types![0]!.definition["postgresql:alignment"], "int4");
});

test("a base type is written as its shell, the functions, then the type", () => {
  const sql = `${setup}${everything}
CREATE TABLE t (a bt);`;
  const written = write(model(sql));
  const at = (text: string) => written.indexOf(text);
  assert.ok(at("CREATE TYPE public.bt;") >= 0);
  assert.ok(at("CREATE TYPE public.bt;") < at("DECLARE EXTERNAL FUNCTION ext.bt_in("));
  assert.ok(at("DECLARE EXTERNAL FUNCTION ext.bt_sub") < at("CREATE TYPE public.bt (INPUT"));
  assert.ok(at("CREATE TYPE public.bt (INPUT") < at("CREATE TABLE public.t"));
  assert.match(written, /CREATE TYPE public\.bt \(INPUT = ext\.bt_in, OUTPUT = ext\.bt_out/);
  assert.deepEqual(byName(model(written)), byName(model(sql)));
  assert.equal(write(model(written)), written);
});

test("a type that uses a base type is written after its completion", () => {
  const sql = `${setup}CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out);
CREATE TYPE c AS (a bt, b integer);
CREATE TYPE plain AS (x integer);`;
  const written = write(model(sql));
  assert.ok(written.indexOf("CREATE TYPE public.plain") < written.indexOf("DECLARE EXTERNAL"));
  assert.ok(written.indexOf("CREATE TYPE public.bt (") < written.indexOf("CREATE TYPE public.c"));
  assert.deepEqual(byName(model(written)), byName(model(sql)));
});

test("a schema without base types is written as before", () => {
  const written = write(model("CREATE TYPE c AS (a integer); CREATE TYPE s;"));
  assert.equal(written, "CREATE TYPE public.c AS (a INTEGER);\nCREATE TYPE public.s;");
});

test("a pseudo-type is a signature type of an external function only", () => {
  assert.ok(
    Result.isFailure(
      Effect.runSync(
        Effect.result(
          schemaDocument.decode("CREATE FUNCTION f(cstring) RETURNS integer AS 'x' LANGUAGE sql;"),
        ),
      ),
    ),
  );
  const database = model(
    "DECLARE EXTERNAL FUNCTION ext.f(cstring, internal, cstring[]) RETURNS internal;",
  );
  assert.deepEqual(database.externals?.functions?.[0]?.signature, [
    { name: "cstring" },
    { name: "internal" },
    { dimensions: 1, name: "cstring" },
  ]);
  assert.match(
    write(database),
    /DECLARE EXTERNAL FUNCTION ext\.f\(CSTRING, INTERNAL, CSTRING\[\]\) RETURNS INTERNAL/,
  );
});

test("a type name that is a pseudo-type is still refused as a column type", () => {
  assert.equal(refusals("CREATE TABLE t (a cstring);")[0]![0], "InvalidDataType");
});

test("a migration creates the shell, then the type, and drops it once", () => {
  const empty = modelOf("");
  const withType = modelOf(`${setup}CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out);`);
  const up = Effect.runSync(script(upMigration(empty, withType), empty, withType));
  const shell = up.indexOf("CREATE TYPE public.bt;");
  assert.ok(shell >= 0 && shell < up.indexOf("CREATE TYPE public.bt (INPUT = ext.bt_in"), up);
  assert.equal(up.split("CREATE TYPE public.bt;").length, 2);
  const down = Effect.runSync(script(upMigration(withType, empty), withType, empty));
  assert.equal(down.split("DROP TYPE public.bt").length, 2, down);
});

test("a change to a base type that ALTER TYPE cannot make is refused, naming the property", () => {
  const before = modelOf(`${setup}CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out);`);
  const after = modelOf(
    `${setup}CREATE TYPE bt (INPUT = ext.bt_in, OUTPUT = ext.bt_out, CATEGORY = 'N');`,
  );
  const result = Effect.runSync(Effect.result(script(upMigration(before, after), before, after)));
  assert.ok(Result.isFailure(result));
  assert.match(
    JSON.stringify(result.failure),
    /UnsupportedTypeChange.*changes its CATEGORY, which PostgreSQL cannot change in place for base types/,
  );
});
