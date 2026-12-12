import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { ParseError } from "@uncutsql/codec";
import type { SchemaValue } from "@uncutsql/core";

import { typeName, typeNames } from "../src/codecs/type-name.ts";
import type { TypeName } from "../src/codecs/type-name.ts";
import { fromDataType, toDataType } from "../src/model/data-type.ts";
import type { DataType } from "../src/model/data-type.ts";

const codec = typeName();

const decodeResult = (source: string) =>
  Effect.runSync(Effect.result(codec.decode({ offset: 0, source })));

/** Decodes the whole of `source`. */
const decode = (source: string): TypeName => {
  const result = decodeResult(source);
  assert.ok(
    Result.isSuccess(result),
    `${source}: ${String(Result.isFailure(result) && result.failure)}`,
  );
  assert.equal(result.success.next.offset, source.length, `${source} should be read whole`);
  return result.success.value;
};

const encode = (value: TypeName): string => Effect.runSync(codec.encode(value));

const encodeFails = (value: unknown): boolean =>
  Result.isFailure(Effect.runSync(Effect.result(codec.encode(value as TypeName))));

const model = (source: string): DataType => {
  const result = toDataType(decode(source));
  assert.ok(
    Result.isSuccess(result),
    `${source}: ${String(Result.isFailure(result) && result.failure.message)}`,
  );
  return result.success;
};

const modelError = (source: string): string => {
  const result = toDataType(decode(source));
  assert.ok(Result.isFailure(result), `${source} should not map to a model value`);
  return result.failure.message;
};

const failure = (source: string): ParseError => {
  const result = decodeResult(source);
  assert.ok(
    Result.isFailure(result) ||
      (Result.isSuccess(result) && result.success.next.offset !== source.length),
    `${source} should be rejected`,
  );
  if (Result.isSuccess(result)) {
    // A partial read: the caller's next token fails. Return a synthetic uncommitted error.
    return new ParseError({
      committed: false,
      expected: ["end"],
      offset: 0,
      source,
    });
  }
  assert.ok(result.failure instanceof ParseError);
  return result.failure;
};

/** Every accepted spelling with its canonical model value. */
const spellings: readonly (readonly [string, DataType])[] = [
  ["smallint", { name: "smallint" }],
  ["int2", { name: "smallint" }],
  ["integer", { name: "integer" }],
  ["int", { name: "integer" }],
  ["int4", { name: "integer" }],
  ["bigint", { name: "bigint" }],
  ["int8", { name: "bigint" }],
  ["real", { name: "real" }],
  ["float4", { name: "real" }],
  ["double precision", { name: "double precision" }],
  ["float8", { name: "double precision" }],
  ["float", { name: "double precision" }],
  ["float(1)", { name: "real" }],
  ["float(24)", { name: "real" }],
  ["float(25)", { name: "double precision" }],
  ["float(53)", { name: "double precision" }],
  ["numeric", { name: "numeric" }],
  ["decimal", { name: "numeric" }],
  ["numeric(10)", { modifiers: [10, 0], name: "numeric" }],
  ["numeric(10, 2)", { modifiers: [10, 2], name: "numeric" }],
  ["decimal(5,5)", { modifiers: [5, 5], name: "numeric" }],
  ["boolean", { name: "boolean" }],
  ["bool", { name: "boolean" }],
  ["text", { name: "text" }],
  ["bytea", { name: "bytea" }],
  ["uuid", { name: "uuid" }],
  ["json", { name: "json" }],
  ["jsonb", { name: "jsonb" }],
  ["date", { name: "date" }],
  ["character varying", { name: "character varying" }],
  ["character varying(20)", { modifiers: [20], name: "character varying" }],
  ["varchar", { name: "character varying" }],
  ["varchar(255)", { modifiers: [255], name: "character varying" }],
  ["character", { modifiers: [1], name: "character" }],
  ["character(3)", { modifiers: [3], name: "character" }],
  ["char", { modifiers: [1], name: "character" }],
  ["char(2)", { modifiers: [2], name: "character" }],
  ["bpchar(4)", { modifiers: [4], name: "character" }],
  ["time", { name: "time without time zone" }],
  ["time(3)", { modifiers: [3], name: "time without time zone" }],
  ["time without time zone", { name: "time without time zone" }],
  ["time(0) without time zone", { modifiers: [0], name: "time without time zone" }],
  ["time with time zone", { name: "time with time zone" }],
  ["time(6) with time zone", { modifiers: [6], name: "time with time zone" }],
  ["timetz", { name: "time with time zone" }],
  ["timetz(2)", { modifiers: [2], name: "time with time zone" }],
  ["timestamp", { name: "timestamp without time zone" }],
  ["timestamp(3)", { modifiers: [3], name: "timestamp without time zone" }],
  ["timestamp without time zone", { name: "timestamp without time zone" }],
  ["timestamp with time zone", { name: "timestamp with time zone" }],
  ["timestamp(1) with time zone", { modifiers: [1], name: "timestamp with time zone" }],
  ["timestamptz", { name: "timestamp with time zone" }],
  ["timestamptz(6)", { modifiers: [6], name: "timestamp with time zone" }],
  ["interval", { name: "interval" }],
  ["interval(4)", { modifiers: [4], name: "interval" }],
  ...[
    "int4range",
    "int8range",
    "numrange",
    "tsrange",
    "tstzrange",
    "daterange",
    "int4multirange",
    "int8multirange",
    "nummultirange",
    "tsmultirange",
    "tstzmultirange",
    "datemultirange",
    "tsvector",
  ].map((name): readonly [string, DataType] => [name, { name } as DataType]),
];

const arrays: readonly (readonly [string, DataType])[] = [
  ["int[]", { dimensions: 1, name: "integer" }],
  ["int[3]", { dimensions: 1, name: "integer" }],
  ["text[][]", { dimensions: 2, name: "text" }],
  ["int4[2][3]", { dimensions: 2, name: "integer" }],
  ["numeric(10,2)[][4][]", { dimensions: 3, modifiers: [10, 2], name: "numeric" }],
  ["timestamptz(3) [ ]", { dimensions: 1, modifiers: [3], name: "timestamp with time zone" }],
  ["time with time zone[]", { dimensions: 1, name: "time with time zone" }],
  ["int ARRAY", { dimensions: 1, name: "integer" }],
  ["varchar(5) array[7]", { dimensions: 1, modifiers: [5], name: "character varying" }],
  ["double precision ARRAY", { dimensions: 1, name: "double precision" }],
  ["int4range[]", { dimensions: 1, name: "int4range" }],
  ["tsvector[2]", { dimensions: 1, name: "tsvector" }],
];

const accepted = [...spellings, ...arrays];

test("every accepted spelling maps to its canonical model value", () => {
  for (const [source, expected] of accepted) {
    assert.deepEqual(model(source), expected, source);
    assert.deepEqual(model(source.toUpperCase()), expected, source.toUpperCase());
  }
});

test("model values are schema values", () => {
  const value: SchemaValue = model("numeric(10, 2)[]");
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value);
});

test("aliases decode to the canonical AST name, and formatting writes it", () => {
  assert.deepEqual(decode("int4"), { name: "integer" });
  assert.deepEqual(decode("decimal(5, 2)"), {
    modifiers: [5, 2],
    name: "numeric",
  });
  assert.deepEqual(decode("bpchar(4)"), { modifiers: [4], name: "character" });
  assert.deepEqual(decode("float(10)"), { modifiers: [10], name: "float" });
  assert.equal(encode(decode("int4")), "INTEGER");
  assert.equal(encode(decode("varchar(255)")), "CHARACTER VARYING(255)");
  assert.equal(encode(decode("timestamp(3) without time zone")), "TIMESTAMP(3)");
  assert.equal(encode(decode("timestamptz(3)")), "TIMESTAMP(3) WITH TIME ZONE");
  assert.equal(encode(decode("timetz")), "TIME WITH TIME ZONE");
  assert.equal(encode(decode("float(10)")), "FLOAT(10)");
  assert.equal(encode(decode("numeric ( 10 , 2 )")), "NUMERIC(10, 2)");
});

test("decode → encode → decode is stable for every accepted fixture", () => {
  for (const [source] of accepted) {
    const ast = decode(source);
    const text = encode(ast);
    assert.deepEqual(decode(text), ast, `${source} → ${text}`);
    assert.equal(encode(decode(text)), text, source);
    assert.equal(encode(JSON.parse(JSON.stringify(ast)) as TypeName), text, source);
  }
});

test("trivia and comments may separate the words of a type", () => {
  assert.deepEqual(decode("  double /* x */ precision"), {
    name: "double precision",
  });
  assert.deepEqual(decode("timestamp -- c\n with\ttime zone"), {
    name: "timestamp with time zone",
  });
});

test("float(p) normalizes by PostgreSQL's bounds", () => {
  assert.match(modelError("float(0)"), /between 1 and 53/);
  assert.match(modelError("float(54)"), /between 1 and 53/);
  assert.deepEqual(model("float(24)"), { name: "real" });
  assert.deepEqual(model("float(25)"), { name: "double precision" });
  assert.deepEqual(model("float"), { name: "double precision" });
});

test("numeric and other modifiers are bounded", () => {
  assert.match(modelError("numeric(0)"), /precision/);
  assert.match(modelError("numeric(1001)"), /precision/);
  assert.match(modelError("numeric(10, 1001)"), /scale/);
  assert.deepEqual(model("numeric(1000, 1000)"), {
    modifiers: [1000, 1000],
    name: "numeric",
  });
  assert.match(modelError("varchar(0)"), /length/);
  assert.match(modelError("char(10485761)"), /length/);
  assert.match(modelError("timestamp(7)"), /precision/);
  assert.match(modelError("interval(7)"), /precision/);
  assert.equal(toDataType({ modifiers: [1], name: "text" }).pipe(Result.isFailure), true);
});

test("array sizes stay in the AST but only the count reaches the model", () => {
  assert.deepEqual(decode("int[2][]"), {
    dimensions: [{ size: 2 }, {}],
    name: "integer",
  });
  assert.deepEqual(decode("int ARRAY[5]"), {
    dimensions: [{ size: 5 }],
    name: "integer",
  });
  assert.deepEqual(decode("int ARRAY"), { dimensions: [{}], name: "integer" });
  assert.equal(encode(decode("int ARRAY[5]")), "INTEGER[5]");
  assert.equal(encode(decode("int array")), "INTEGER[]");
  assert.deepEqual(model("int[2][3]"), model("int[][]"));
});

test("the type ends where the next token is not part of it", () => {
  for (const [source, end] of [
    ["int not null", 3],
    ["timestamp with check", 9],
    ['text collate "C"', 4],
    ["int[] array", 5],
    ["int array [1][2]", 13],
    ["character(3) varying", 12],
  ] as const) {
    const result = decodeResult(source);
    assert.ok(Result.isSuccess(result), source);
    assert.equal(result.success.next.offset, end, source);
  }
});

test("out-of-scope built-in names are committed errors", () => {
  for (const source of [
    "money",
    "inet",
    "cidr",
    "point",
    "polygon",
    "bit",
    "varbit",
    "tsquery",
    "xml",
    "oid",
    "regclass",
  ]) {
    const error = failure(source);
    assert.ok(error.committed, source);
    assert.match(error.expected.join(), /not supported/, source);
  }
});

test("serial names are committed errors outside a CREATE TABLE column type", () => {
  for (const source of ["serial", "serial2", "serial4", "serial8", "bigserial", "smallserial"]) {
    const error = failure(source);
    assert.ok(error.committed, source);
    assert.match(
      error.expected.join(),
      /only supported as the type of a CREATE TABLE column/,
      source,
    );
  }
});

test("what is not a name fails without committing", () => {
  for (const source of ['""', "123", "", "select", "precision"]) {
    const error = failure(source);
    if (source !== '""') {
      assert.ok(!error.committed, source);
    }
  }
});

test("user type names are read as written, as a fixed point", () => {
  for (const [source, ast, text] of [
    ["Status", { name: "status" }, "status"],
    ["status_enum[]", { dimensions: [{}], name: "status_enum" }, "status_enum[]"],
    ["status [3] []", { dimensions: [{ size: 3 }, {}], name: "status" }, "status[3][]"],
    ["status ARRAY", { dimensions: [{}], name: "status" }, "status[]"],
    ["status array[4]", { dimensions: [{ size: 4 }], name: "status" }, "status[4]"],
    ['"Status"', { name: "Status" }, '"Status"'],
    ['"select"', { name: "select" }, '"select"'],
    ['"integer"', { name: "integer" }, '"integer"'],
    ['"double"', { name: "double" }, '"double"'],
    ['"My App"."Mixed Type"', { name: "Mixed Type", schema: "My App" }, '"My App"."Mixed Type"'],
    ['"public"."Role"[]', { dimensions: [{}], name: "Role", schema: "public" }, 'public."Role"[]'],
    ["public.mytype", { name: "mytype", schema: "public" }, "public.mytype"],
    ["public.tsvector", { name: "tsvector", schema: "public" }, "public.tsvector"],
    ["extensions.int4", { name: "int4", schema: "extensions" }, "extensions.int4"],
    ["app.select", { name: "select", schema: "app" }, 'app."select"'],
    ["postgis", { name: "postgis" }, "postgis"],
  ] as const) {
    const expected = { ...ast, userDefined: true };
    assert.deepEqual(decode(source), expected, source);
    assert.equal(encode(decode(source)), text, source);
    assert.deepEqual(decode(text), expected, source);
    assert.equal(encode(JSON.parse(JSON.stringify(expected)) as TypeName), text, source);
  }
});

test("user type names take no modifiers and have at most two parts", () => {
  for (const [source, offset, expected] of [
    ["status(3)", 6, "type name (user type names take no modifiers)"],
    ["public.status (3)", 14, "type name (user type names take no modifiers)"],
    ["a.b.c", 3, "type name (a three-part type name is not supported yet)"],
    ["t%ROWTYPE", 1, "type name (%TYPE and %ROWTYPE are not supported yet)"],
  ] as const) {
    const error = failure(source);
    assert.ok(error.committed, source);
    assert.deepEqual([error.offset, error.expected], [offset, [expected]], source);
  }
});

test("built-in names do not read as user types", () => {
  for (const [source, offset, expected] of [
    ["inet", 0, "built-in type name (type inet is not supported yet)"],
    ["money[]", 0, "built-in type name (type money is not supported yet)"],
    ["_int4", 0, "built-in type name (type _int4 is not supported yet)"],
    ["tsquery", 0, "built-in type name (type tsquery is not supported yet)"],
    ['"tsquery"', 0, "built-in type name (type tsquery is not supported yet)"],
    ['"char"', 0, "built-in type name (type char is not supported yet)"],
    ["pg_catalog.int4", 0, "built-in type name (type pg_catalog.int4 is not supported yet)"],
  ] as const) {
    const error = failure(source);
    assert.ok(error.committed, source);
    assert.deepEqual([error.offset, error.expected], [offset, [expected]], source);
  }
  for (const source of ['"int4"', '"citext"', '"serial"', 'public."citext"']) {
    const error = failure(source);
    assert.ok(error.committed, source);
    assert.match(error.expected.join(), /quoted spelling/, source);
  }
});

test("interval fields and malformed modifiers are rejected", () => {
  for (const source of [
    "interval year",
    "interval day to second",
    "interval(3) second",
    "int(4)",
    "text(10)",
    "double precision(3)",
    "timestamp with time zone(3)",
    "numeric(1, 2, 3)",
    "float(1, 2)",
    "varchar(1.5)",
    "varchar()",
    "varchar(10",
    "bpchar",
    "double",
    "timestamp without zone",
    "timestamp with time",
    "int[",
    "int[x]",
    "int ARRAY[]",
  ]) {
    assert.ok(failure(source).committed, source);
  }
});

test("partial or unsupported multi-word spellings are not read whole", () => {
  for (const source of ["char varying(3)", "national character", "int2vector"]) {
    failure(source);
  }
});

test("encoding validates the AST", () => {
  for (const value of [
    null,
    { name: "serial" },
    { name: "float8" },
    { modifiers: [1], name: "integer" },
    { modifiers: [1, 2], name: "varchar" },
    { modifiers: [1, 2], name: "character varying" },
    { modifiers: [], name: "numeric" },
    { modifiers: [-1], name: "numeric" },
    { modifiers: [1.5], name: "numeric" },
    { modifiers: ["1"], name: "numeric" },
    { dimensions: [], name: "text" },
    { dimensions: [{ size: -1 }], name: "text" },
    { dimensions: [null], name: "text" },
  ]) {
    assert.ok(encodeFails(value), JSON.stringify(value));
  }
});

test("catalog extension types parse unqualified and qualified by one schema", () => {
  assert.deepEqual(decode("citext"), { name: "citext" });
  assert.deepEqual(decode("CITEXT"), { name: "citext" });
  assert.deepEqual(decode("public.citext"), {
    name: "citext",
    schema: "public",
  });
  assert.deepEqual(decode('"Ext".hstore'), { name: "hstore", schema: "Ext" });
  assert.deepEqual(decode("extensions . citext[]"), {
    dimensions: [{}],
    name: "citext",
    schema: "extensions",
  });
  assert.deepEqual(decode("hstore ARRAY"), {
    dimensions: [{}],
    name: "hstore",
  });
  assert.deepEqual(decode("vector"), { name: "vector" });
  assert.deepEqual(decode("vector ( 1536 )"), {
    modifiers: [1536],
    name: "vector",
  });
  assert.deepEqual(decode("public.vector(20)"), {
    modifiers: [20],
    name: "vector",
    schema: "public",
  });
  assert.deepEqual(decode("halfvec(3)[]"), {
    dimensions: [{}],
    modifiers: [3],
    name: "halfvec",
  });
  assert.deepEqual(decode("sparsevec(5)"), {
    modifiers: [5],
    name: "sparsevec",
  });
});

test("extension types format in lower case with their qualifier, as a fixed point", () => {
  for (const [source, text] of [
    ["CITEXT", "citext"],
    ["Public.CITEXT", "public.citext"],
    ['"Ext".hstore[3]', '"Ext".hstore[3]'],
    ["extensions.citext ARRAY", "extensions.citext[]"],
    ["public.vector( 20 )", "public.vector(20)"],
    ["vector(1536)[]", "vector(1536)[]"],
  ] as const) {
    const ast = decode(source);
    assert.equal(encode(ast), text, source);
    assert.deepEqual(decode(text), ast, source);
    assert.equal(encode(JSON.parse(JSON.stringify(ast)) as TypeName), text, source);
  }
});

test("extension types follow the catalog's modifier rule", () => {
  for (const [source, expected] of [
    ["citext(1)", "citext without type modifiers"],
    ["public.hstore(2)", "hstore without type modifiers"],
    ["vector()", "vector with one positive integer modifier"],
    ["vector(0)", "vector with one positive integer modifier"],
    ["vector(1, 2)", "vector with one positive integer modifier"],
    ["vector(1.5)", "vector with one positive integer modifier"],
    ["vector(x)", "vector with one positive integer modifier"],
    ["vector(3", "vector with one positive integer modifier"],
    ["vector(3)(4)", "vector with one positive integer modifier"],
    ["public.halfvec(-1)", "halfvec with one positive integer modifier"],
  ] as const) {
    const error = failure(source);
    assert.ok(error.committed, source);
    assert.deepEqual(error.expected, [expected], source);
  }
});

test("extension types map to a model value with their schema", () => {
  assert.deepEqual(model("citext"), { name: "citext", schema: "public" });
  assert.deepEqual(model("public.citext"), {
    name: "citext",
    schema: "public",
  });
  assert.deepEqual(model("extensions.citext[][]"), {
    dimensions: 2,
    name: "citext",
    schema: "extensions",
  });
  assert.deepEqual(model("vector(1536)"), {
    modifiers: [1536],
    name: "vector",
    schema: "public",
  });
  assert.notDeepEqual(model("vector(1536)"), model("vector(768)"));
  assert.match(modelError("vector(16001)"), /^dimensions for type vector cannot exceed 16000$/);
  assert.deepEqual(model("vector(16000)"), {
    modifiers: [16000],
    name: "vector",
    schema: "public",
  });
});

test("fromDataType qualifies an extension type unless its schema is public", () => {
  assert.deepEqual(fromDataType({ name: "citext", schema: "public" }).pipe(Result.getOrThrow), {
    name: "citext",
  });
  assert.deepEqual(
    fromDataType({
      dimensions: 1,
      modifiers: [3],
      name: "vector",
      schema: "ext",
    }).pipe(Result.getOrThrow),
    { dimensions: [{}], modifiers: [3], name: "vector", schema: "ext" },
  );
  for (const value of [
    { name: "citext" },
    { name: "citext", schema: "" },
    { name: "citext", schema: 1 },
    { name: "integer", schema: "public" },
    { name: "mytype", schema: "public" },
  ]) {
    assert.ok(Result.isFailure(fromDataType(value)), JSON.stringify(value));
  }
});

test("encoding validates user type ASTs", () => {
  for (const value of [
    { name: "", userDefined: true },
    { name: "int4", userDefined: true },
    { name: "inet", userDefined: true },
    { name: "serial", userDefined: true },
    { name: "citext", userDefined: true },
    { modifiers: [1], name: "status", userDefined: true },
    { name: "int4", schema: "pg_catalog", userDefined: true },
    { name: "citext", schema: "public", userDefined: true },
    { name: "status", schema: "", userDefined: true },
  ]) {
    assert.ok(encodeFails(value), JSON.stringify(value));
  }
});

test("encoding validates extension type ASTs", () => {
  for (const value of [
    { modifiers: [1], name: "citext" },
    { modifiers: [0], name: "vector" },
    { modifiers: [1, 2], name: "vector" },
    { name: "mytype", schema: "public" },
    { name: "integer", schema: "public" },
    { name: "citext", schema: "" },
  ]) {
    assert.ok(encodeFails(value), JSON.stringify(value));
  }
});

test("the closed name list is frozen and every name encodes", () => {
  assert.ok(Object.isFrozen(typeNames));
  assert.ok(Object.isFrozen(codec));
  for (const name of typeNames) {
    assert.deepEqual(decode(encode({ name })), { name });
  }
});
