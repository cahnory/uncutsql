import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { EncodeError, ParseError } from "@uncutsql/codec";

import { duckdbGrammar, grammar, typeName } from "../src/index.ts";
import type { TypeName } from "../src/index.ts";
import { formatDataType, fromDataType, toDataType } from "../src/model/data-type.ts";

const decode = (source: string, codec = typeName) =>
  Effect.runSync(Effect.result(codec.decode({ offset: 0, source })));

const parse = (source: string): TypeName => {
  const result = decode(source);
  assert.ok(Result.isSuccess(result), `${source} should decode: ${String(result)}`);
  assert.equal(result.success.next.offset, source.length, `${source} should be read whole`);
  return result.success.value;
};

const format = (type: TypeName): string => Effect.runSync(typeName.encode(type));

/** Asserts a committed ParseError whose expected text contains `message`, at `offset` if given. */
const committed = (source: string, message: string, offset?: number): void => {
  const result = decode(source);
  assert.ok(Result.isFailure(result), `${source} should fail`);
  const error = result.failure;
  assert.ok(error instanceof ParseError, `${source} should fail with a ParseError`);
  assert.equal(error.committed, true, `${source} should fail committed`);
  assert.ok(
    error.expected.some((text) => text.includes(message)),
    `${source}: ${JSON.stringify(error.expected)} should name ${message}`,
  );
  if (offset !== undefined) {
    assert.equal(error.offset, offset, `${source} offset`);
  }
};

/** parse → format gives `canonical`, and canonical parses back to the same AST. */
const roundTrip = (source: string, canonical: string): void => {
  const type = parse(source);
  assert.equal(format(type), canonical, source);
  assert.deepEqual(parse(canonical), type, canonical);
};

// ---------------------------------------------------------------------------
// Aliases and canonical spellings.

const aliases: readonly (readonly [string, string])[] = [
  ["BOOLEAN", "BOOLEAN"],
  ["bool", "BOOLEAN"],
  ["Logical", "BOOLEAN"],
  ["TINYINT", "TINYINT"],
  ["int1", "TINYINT"],
  ["SMALLINT", "SMALLINT"],
  ["INT2", "SMALLINT"],
  ["short", "SMALLINT"],
  ["INTEGER", "INTEGER"],
  ["int", "INTEGER"],
  ["INT4", "INTEGER"],
  ["signed", "INTEGER"],
  ["BIGINT", "BIGINT"],
  ["int8", "BIGINT"],
  ["LONG", "BIGINT"],
  ["HUGEINT", "HUGEINT"],
  ["UTINYINT", "UTINYINT"],
  ["usmallint", "USMALLINT"],
  ["UINTEGER", "UINTEGER"],
  ["ubigint", "UBIGINT"],
  ["UHUGEINT", "UHUGEINT"],
  ["FLOAT", "FLOAT"],
  ["float4", "FLOAT"],
  ["REAL", "FLOAT"],
  ["DOUBLE", "DOUBLE"],
  ["float8", "DOUBLE"],
  ["VARCHAR", "VARCHAR"],
  ["char", "VARCHAR"],
  ["BPCHAR", "VARCHAR"],
  ["text", "VARCHAR"],
  ["STRING", "VARCHAR"],
  ["BLOB", "BLOB"],
  ["bytea", "BLOB"],
  ["BINARY", "BLOB"],
  ["varbinary", "BLOB"],
  ["DATE", "DATE"],
  ["time", "TIME"],
  ["TIMESTAMP", "TIMESTAMP"],
  ["datetime", "TIMESTAMP"],
  ["TIMESTAMPTZ", "TIMESTAMP WITH TIME ZONE"],
  ["timestamp with time zone", "TIMESTAMP WITH TIME ZONE"],
  ["TIMESTAMP  /* c */ WITH TIME ZONE", "TIMESTAMP WITH TIME ZONE"],
  ["INTERVAL", "INTERVAL"],
  ["uuid", "UUID"],
];

test("every alias decodes to its canonical type and formats in upper case", () => {
  for (const [source, canonical] of aliases) {
    roundTrip(source, canonical);
  }
  assert.deepEqual(parse("int4"), { name: "integer" });
  assert.deepEqual(parse("TIMESTAMPTZ"), { name: "timestamptz" });
});

test("DECIMAL and NUMERIC fill in precision and scale", () => {
  assert.deepEqual(parse("DECIMAL"), { name: "decimal", precision: 18, scale: 3 });
  assert.deepEqual(parse("numeric"), { name: "decimal", precision: 18, scale: 3 });
  assert.deepEqual(parse("DECIMAL(10)"), { name: "decimal", precision: 10, scale: 0 });
  assert.deepEqual(parse("NUMERIC(18, 3)"), parse("DECIMAL"));
  roundTrip("numeric", "DECIMAL(18,3)");
  roundTrip("decimal( 10 )", "DECIMAL(10,0)");
  roundTrip("DECIMAL(38, 38)", "DECIMAL(38,38)");
  committed("DECIMAL(18,)", "DECIMAL(p,) is not supported", 11);
  committed("DECIMAL(39)", "DECIMAL width must be between 1 and 38", 8);
  committed("DECIMAL(0)", "DECIMAL width must be between 1 and 38");
  committed("DECIMAL(5,6)", "DECIMAL scale cannot be greater than width", 10);
  committed("DECIMAL(1.5)", "integer");
});

test("VARCHAR and its aliases with a length are refused with the CHECK advice", () => {
  for (const source of ["VARCHAR(10)", "char(1)", "BPCHAR(3)", "TEXT(3)", "string (3)"]) {
    committed(source, "DuckDB ignores VARCHAR lengths; use CHECK (length(column) <= n)");
  }
  committed("INTEGER(3)", "INTEGER takes no parameters", 7);
  committed("TIMESTAMP(3)", "TIMESTAMP takes no parameters");
});

test("spellings outside the closed list name the canonical form", () => {
  committed("DOUBLE PRECISION", "write DOUBLE", 0);
  committed("CHAR VARYING", "write VARCHAR", 0);
  committed("TIMESTAMP WITHOUT TIME ZONE", "write TIMESTAMP", 0);
  committed("TIME WITHOUT TIME ZONE", "write TIME", 0);
  committed("TIMESTAMP WITH TIME", "ZONE");
});

// ---------------------------------------------------------------------------
// Lists and arrays.

test("suffixes apply left to right: INTEGER[3][] is a LIST of INTEGER[3]", () => {
  assert.deepEqual(parse("INTEGER[3][]"), {
    element: { element: { name: "integer" }, length: 3, name: "array" },
    name: "list",
  });
  assert.deepEqual(parse("INTEGER[][3]"), {
    element: { element: { name: "integer" }, name: "list" },
    length: 3,
    name: "array",
  });
  roundTrip("int[3][]", "INTEGER[3][]");
  roundTrip("int [ ] [ 2 ]", "INTEGER[][2]");
  roundTrip("TIMESTAMPTZ[]", "TIMESTAMP WITH TIME ZONE[]");
  committed("INTEGER[0]", "ARRAY length must be between 1 and 100000", 8);
  committed("INTEGER[100001]", "ARRAY length must be between 1 and 100000");
  committed("INTEGER[3", '"]"');
});

test("LIST(T) and ARRAY(T) are refused with 'write T[]'", () => {
  committed("LIST(INTEGER)", "LIST(T) is not supported: write T[]", 0);
  committed("array(INTEGER)", "ARRAY(T) is not supported: write T[]", 0);
  committed("LIST", "unknown type list");
});

// ---------------------------------------------------------------------------
// STRUCT, MAP, UNION, ENUM.

test("STRUCT keeps field order and spelling, and quotes field names like DuckDB", () => {
  assert.deepEqual(parse('STRUCT(b INTEGER, "A c" VARCHAR)'), {
    fields: [
      { name: "b", type: { name: "integer" } },
      { name: "A c", type: { name: "varchar" } },
    ],
    name: "struct",
  });
  roundTrip("struct(MyField int, `b q` text)", 'STRUCT(MyField INTEGER, "b q" VARCHAR)');
  // Every keyword is quoted when written; only reserved ones must be quoted when read.
  roundTrip(
    'STRUCT(key INT, "select" INT, time INT, map INT, "a""b" INT, _x1 INT, "1a" INT)',
    'STRUCT("key" INTEGER, "select" INTEGER, "time" INTEGER, "map" INTEGER, "a""b" INTEGER, _x1 INTEGER, "1a" INTEGER)',
  );
  const select = decode("STRUCT(select INTEGER)");
  assert.ok(Result.isFailure(select));
  committed("STRUCT()", "the empty STRUCT is not supported", 7);
  committed("STRUCT(a INTEGER,)", "a trailing comma is not supported");
  committed("STRUCT(a)", "type name");
});

test("MAP(K, V) reads two types", () => {
  assert.deepEqual(parse("MAP(VARCHAR, INTEGER[])"), {
    key: { name: "varchar" },
    name: "map",
    value: { element: { name: "integer" }, name: "list" },
  });
  roundTrip("map(text,int)", "MAP(VARCHAR, INTEGER)");
  committed("MAP(INTEGER)", '","');
});

test("UNION has 1 to 255 ordered members", () => {
  roundTrip("UNION(num INT, str TEXT)", "UNION(num INTEGER, str VARCHAR)");
  const members = (count: number) =>
    Array.from({ length: count }, (_, index) => `m${index} INTEGER`).join(", ");
  const largest = parse(`UNION(${members(255)})`);
  assert.equal(largest.name === "union" && largest.members.length, 255);
  committed(`UNION(${members(256)})`, "UNION has at most 255 members");
  committed("UNION()", "UNION needs at least one member");
});

test("ENUM keeps ordered, distinct values", () => {
  assert.deepEqual(parse("ENUM('b', 'a', 'A', '')"), {
    name: "enum",
    values: ["b", "a", "A", ""],
  });
  roundTrip("enum('it''s','x')", "ENUM('it''s', 'x')");
  roundTrip("ENUM('x')[]", "ENUM('x')[]");
  committed("ENUM('a', 'a')", "duplicate ENUM value 'a'", 10);
  committed("ENUM()", "ENUM needs at least one value", 5);
  committed("ENUM(a)", "string literal");
});

test("field and tag names that are equal under ASCII folding are diagnosed", () => {
  committed("STRUCT(a INTEGER, A VARCHAR)", 'duplicate STRUCT field name "A"', 18);
  committed('STRUCT("Ab" INTEGER, aB VARCHAR)', 'duplicate STRUCT field name "aB"');
  committed("UNION(t INTEGER, T VARCHAR)", 'duplicate UNION tag name "T"');
  // Nested structs have their own name spaces.
  roundTrip("STRUCT(a STRUCT(a INT), b INT)", "STRUCT(a STRUCT(a INTEGER), b INTEGER)");
});

test("nested STRUCT, MAP, UNION and LIST round-trip at depth 3 and more", () => {
  roundTrip(
    "struct(a struct(b map(int, union(c int[2], d text[]))))",
    "STRUCT(a STRUCT(b MAP(INTEGER, UNION(c INTEGER[2], d VARCHAR[]))))",
  );
  roundTrip(
    "MAP(INT[], STRUCT(x UNION(l STRUCT(y DECIMAL(5)[])[], e ENUM('a'))))[][4]",
    "MAP(INTEGER[], STRUCT(x UNION(l STRUCT(y DECIMAL(5,0)[])[], e ENUM('a'))))[][4]",
  );
  let source = "INTEGER";
  for (let depth = 0; depth < 20; depth++) {
    source = depth % 2 === 0 ? `STRUCT(f ${source})[]` : `MAP(VARCHAR, ${source})`;
  }
  assert.equal(format(parse(source)), source);
});

// ---------------------------------------------------------------------------
// Out-of-scope types.

test("every out-of-scope type is a committed error naming it", () => {
  for (const [source, name] of [
    ["TUPLE(INTEGER)", "TUPLE"],
    ["VARIANT", "VARIANT"],
    ["BIT", "BIT"],
    ["bitstring", "BITSTRING"],
    ["BIGNUM", "BIGNUM"],
    ["TIME WITH TIME ZONE", "TIME WITH TIME ZONE"],
    ["timetz", "TIMETZ"],
    ["TIMESTAMP_S", "TIMESTAMP_S"],
    ["TIMESTAMP_MS", "TIMESTAMP_MS"],
    ["timestamp_ns", "TIMESTAMP_NS"],
    ["JSON", "JSON"],
    ["GEOMETRY", "GEOMETRY"],
  ] as const) {
    committed(source, `${name} is not supported`, 0);
  }
  committed("INET", "unknown type inet", 0);
  committed("mood", "unknown type mood", 0);
  committed("  PRIMARY KEY", "unknown type primary", 2);
  committed('"INTEGER"', "quoted type names are not supported", 0);
  committed("main.INTEGER", "schema-qualified type names are not supported", 0);
});

test("a missing type fails uncommitted", () => {
  for (const source of ["", "(", "1"]) {
    const result = decode(source);
    assert.ok(Result.isFailure(result) && !result.failure.committed, source);
  }
});

test("invalid ASTs do not encode", () => {
  for (const value of [
    { name: "json" },
    { name: "decimal", precision: 40, scale: 0 },
    { name: "decimal", precision: 4, scale: 5 },
    { name: "enum", values: [] },
    { name: "enum", values: ["a", "a"] },
    { element: { name: "integer" }, length: 0, name: "array" },
    { fields: [], name: "struct" },
    {
      fields: [
        { name: "a", type: { name: "integer" } },
        { name: "A", type: { name: "integer" } },
      ],
      name: "struct",
    },
    { fields: [{ name: "", type: { name: "integer" } }], name: "struct" },
    { element: { name: "nope" }, name: "list" },
  ]) {
    const result = Effect.runSync(Effect.result(typeName.encode(value as TypeName)));
    assert.ok(Result.isFailure(result), JSON.stringify(value));
    assert.ok(result.failure instanceof EncodeError);
  }
});

// ---------------------------------------------------------------------------
// The assembly.

test("duckdbGrammar() returns a frozen record whose assemblies are independent", () => {
  const other = duckdbGrammar();
  assert.ok(Object.isFrozen(grammar) && Object.isFrozen(other));
  assert.ok(Object.isFrozen(grammar.typeName));
  assert.notEqual(other.typeName, grammar.typeName);
  assert.notEqual(other.lexicon, grammar.lexicon);
  assert.notEqual(other.lexical, grammar.lexical);
  assert.equal(grammar.typeName, typeName);
  assert.throws(() => (grammar.lexicon.reserved as Set<string>).add("key"));
  const source = "STRUCT(a MAP(INT, INT[]))";
  assert.deepEqual(decode(source, other.typeName), decode(source, grammar.typeName));
});

// ---------------------------------------------------------------------------
// The model value.

test("toDataType keeps struct and union order in arrays with folded keys", () => {
  assert.deepEqual(toDataType(parse('STRUCT(Zed INT, "a B" UNION(Num INT, s TEXT[3]))')), {
    fields: [
      { key: "zed", name: "Zed", type: { name: "integer" } },
      {
        key: "a b",
        name: "a B",
        type: {
          members: [
            { key: "num", name: "Num", type: { name: "integer" } },
            {
              key: "s",
              name: "s",
              type: { element: { name: "varchar" }, length: 3, name: "array" },
            },
          ],
          name: "union",
        },
      },
    ],
    name: "struct",
  });
  assert.deepEqual(toDataType(parse("NUMERIC")), toDataType(parse("DECIMAL(18, 3)")));
  assert.deepEqual(toDataType(parse("MAP(TEXT, ENUM('x'))")), {
    key: { name: "varchar" },
    name: "map",
    value: { name: "enum", values: ["x"] },
  });
});

test("model values convert back to the canonical spelling", () => {
  for (const source of [
    "BOOLEAN",
    "TIMESTAMP WITH TIME ZONE",
    "DECIMAL(10,2)",
    "ENUM('a', 'b')",
    "INTEGER[3][]",
    'STRUCT("key" INTEGER, B VARCHAR)',
    "MAP(VARCHAR, UNION(n INTEGER, s VARCHAR))",
  ]) {
    const model = JSON.parse(JSON.stringify(toDataType(parse(source)))) as unknown;
    assert.equal(Effect.runSync(formatDataType(model)), source);
    const back = fromDataType(model);
    assert.ok(Result.isSuccess(back));
    assert.deepEqual(back.success, parse(source));
  }
});

test("fromDataType refuses values outside DuckdbDataType with an EncodeError", () => {
  const integer = { name: "integer" };
  for (const value of [
    null,
    "integer",
    { name: "INTEGER" },
    { name: "int" },
    { name: "json" },
    { length: 3, name: "integer" },
    { name: "decimal", precision: 10 },
    { name: "decimal", precision: 39, scale: 0 },
    { name: "enum", values: "a" },
    { name: "enum", values: [1] },
    { name: "list" },
    { element: { name: "nope" }, name: "list" },
    { element: integer, length: 0, name: "array" },
    { fields: { a: integer }, name: "struct" },
    { fields: [{ name: "a", type: integer }], name: "struct" },
    { fields: [{ key: "A", name: "A", type: integer }], name: "struct" },
    {
      fields: [
        { key: "a", name: "a", type: integer },
        { key: "a", name: "A", type: integer },
      ],
      name: "struct",
    },
    { members: [], name: "union" },
    { key: integer, name: "map" },
  ]) {
    const result = fromDataType(value);
    assert.ok(Result.isFailure(result), JSON.stringify(value));
    assert.ok(result.failure instanceof EncodeError);
    const formatted = Effect.runSync(Effect.result(formatDataType(value)));
    assert.ok(Result.isFailure(formatted) && formatted.failure instanceof EncodeError);
  }
});
