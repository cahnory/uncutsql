// Native probes P33–P36 and P44 of ADR 0015, Decision 11 (DuckDB semantic resolution). Numbers
// are read back as VARCHAR. `tests/native.test.ts` compares each observation with the expected
// value recorded here. The results are recorded in docs/dialects-poc.md (DIA-14-28).
import type { DuckDBConnection } from "@duckdb/node-api";

import { primitiveMappings } from "../../src/semantic/column-type.ts";
import type { Case } from "./probes.ts";

// ---------------------------------------------------------------------------
// P33: bounds. Each integer type's minimum and maximum, taken from the resolver's table, store and
// read back exactly, and one beyond fails. Decimal rounding and range, `nan` and `inf` in reals.

const integerNames = [
  "tinyint",
  "smallint",
  "integer",
  "bigint",
  "hugeint",
  "utinyint",
  "usmallint",
  "uinteger",
  "ubigint",
  "uhugeint",
] as const;

/** The physical type name DuckDB's conversion errors use. */
const physicalNames: Readonly<Record<(typeof integerNames)[number], string>> = {
  bigint: "INT64",
  hugeint: "INT128",
  integer: "INT32",
  smallint: "INT16",
  tinyint: "INT8",
  ubigint: "UINT64",
  uhugeint: "UINT128",
  uinteger: "UINT32",
  usmallint: "UINT16",
  utinyint: "UINT8",
};

const outOfRange = (name: (typeof integerNames)[number], value: bigint): string =>
  `error Conversion Error: Could not convert string '${value}' to ${physicalNames[name]}`;

// An INSERT's outcome is its row count.
export const integerBoundCases: readonly Case[] = integerNames.flatMap((name): Case[] => {
  const { maximum, minimum } = primitiveMappings[name].domain;
  const table = `b_${name}`;
  return [
    [`CREATE TABLE ${table} (v ${name.toUpperCase()})`, "ok"],
    [`INSERT INTO ${table} VALUES ('${minimum}'), ('${maximum}')`, "2"],
    [`SELECT string_agg(v::VARCHAR, ',' ORDER BY v) FROM ${table}`, `${minimum},${maximum}`],
    [
      `INSERT INTO ${table} VALUES ('${BigInt(minimum) - 1n}')`,
      outOfRange(name, BigInt(minimum) - 1n),
    ],
    [
      `INSERT INTO ${table} VALUES ('${BigInt(maximum) + 1n}')`,
      outOfRange(name, BigInt(maximum) + 1n),
    ],
  ];
});

export const decimalBoundCases: readonly Case[] = [
  ["CREATE TABLE d (v DECIMAL(5,2))", "ok"],
  ["INSERT INTO d VALUES (999.994), (-999.994)", "2"],
  ["SELECT string_agg(v::VARCHAR, ',' ORDER BY v) FROM d", "-999.99,999.99"],
  [
    "INSERT INTO d VALUES (1000)",
    "error Conversion Error: Could not cast value 1000 to DECIMAL(5,2)",
  ],
  [
    "INSERT INTO d VALUES (-999.995)",
    'error Conversion Error: Casting value "-999.995" to type DECIMAL(5,2) failed: value is out of range!',
  ],
  ["CREATE TABLE d0 (v DECIMAL(38,0))", "ok"],
  [`INSERT INTO d0 VALUES ('${"9".repeat(38)}'), ('-${"9".repeat(38)}')`, "2"],
  ["SELECT string_agg(v::VARCHAR, ',' ORDER BY v) FROM d0", `-${"9".repeat(38)},${"9".repeat(38)}`],
  [
    `INSERT INTO d0 VALUES ('1${"0".repeat(38)}')`,
    `error Conversion Error: Could not convert string "1${"0".repeat(38)}" to DECIMAL(38,0)`,
  ],
  ["CREATE TABLE d38 (v DECIMAL(38,38))", "ok"],
  [`INSERT INTO d38 VALUES ('0.${"9".repeat(38)}'), ('-0.${"9".repeat(38)}')`, "2"],
  // DuckDB writes a scale-only decimal without its leading zero.
  [
    "SELECT string_agg(v::VARCHAR, ',' ORDER BY v) FROM d38",
    `-.${"9".repeat(38)},.${"9".repeat(38)}`,
  ],
  [
    "INSERT INTO d38 VALUES ('1')",
    'error Conversion Error: Could not convert string "1" to DECIMAL(38,38)',
  ],
];

export const realCases: readonly Case[] = [
  ["CREATE TABLE r (f FLOAT, d DOUBLE)", "ok"],
  ["INSERT INTO r VALUES ('nan', 'nan'), ('inf', 'inf'), ('-inf', '-inf')", "3"],
  [
    "SELECT string_agg(f::VARCHAR || '/' || d::VARCHAR, ',' ORDER BY d) FROM r",
    "-inf/-inf,inf/inf,nan/nan",
  ],
];

// ---------------------------------------------------------------------------
// P34: temporal values. TIME accepts 24:00:00; DATE and TIMESTAMP accept the infinities.

export const temporalCases: readonly Case[] = [
  ["CREATE TABLE tt (t TIME, d DATE, ts TIMESTAMP, tz TIMESTAMPTZ)", "ok"],
  ["INSERT INTO tt (t) VALUES ('24:00:00'), ('00:00:00')", "2"],
  ["SELECT string_agg(t::VARCHAR, ',' ORDER BY t) FROM tt", "00:00:00,24:00:00"],
  [
    "INSERT INTO tt (t) VALUES ('24:00:01')",
    'error Conversion Error: time field value out of range: "24:00:01", expected format is ([YYYY-MM-DD ]HH:MM:SS[.MS])',
  ],
  [
    "INSERT INTO tt (d, ts, tz) VALUES ('infinity', 'infinity', 'infinity'), ('-infinity', '-infinity', '-infinity')",
    "2",
  ],
  [
    "SELECT string_agg(d::VARCHAR || '/' || ts::VARCHAR || '/' || tz::VARCHAR, ',' ORDER BY d) FROM tt WHERE d IS NOT NULL",
    "-infinity/-infinity/-infinity,infinity/infinity/infinity",
  ],
];

// ---------------------------------------------------------------------------
// P35: nested values. NULL elements, fields and map values; NULL and repeated map keys fail;
// array length; missing, extra and case-folded struct fields; nested map keys.

export const nestedValueCases: readonly Case[] = [
  [
    "CREATE TABLE n (l INTEGER[], a INTEGER[2], s STRUCT(x INTEGER, y VARCHAR), m MAP(VARCHAR, INTEGER))",
    "ok",
  ],
  ["INSERT INTO n VALUES ([1, NULL], [NULL, 2], {'x': NULL, 'y': 'a'}, MAP {'k': NULL})", "1"],
  [
    "SELECT l::VARCHAR || ' ' || a::VARCHAR || ' ' || s::VARCHAR || ' ' || m::VARCHAR FROM n",
    "[1, NULL] [NULL, 2] {'x': NULL, 'y': a} {k=NULL}",
  ],
  [
    "INSERT INTO n (m) VALUES (MAP {NULL: 1})",
    "error Invalid Input Error: Map keys can not be NULL.",
  ],
  [
    "INSERT INTO n (m) VALUES (MAP {'k': 1, 'k': 2})",
    "error Invalid Input Error: Map keys must be unique.",
  ],
  [
    "INSERT INTO n (a) VALUES ([1, 2, 3])",
    "error Conversion Error: Cannot cast list with length 3 to array with length 2",
  ],
  ["DELETE FROM n", "1"],
  // A missing field stores NULL and an extra field is dropped.
  ["INSERT INTO n (s) VALUES ({'x': 1})", "1"],
  ["INSERT INTO n (s) VALUES ({'x': 2, 'y': 'b', 'z': 3})", "1"],
  [
    "SELECT string_agg(s::VARCHAR, ',' ORDER BY s.x) FROM n",
    "{'x': 1, 'y': NULL},{'x': 2, 'y': b}",
  ],
  // Field names match case-insensitively and read back with the declared spelling.
  ["CREATE TABLE f (s STRUCT(Ab INTEGER))", "ok"],
  ["INSERT INTO f VALUES ({'ab': 1})", "1"],
  ["SELECT s::VARCHAR FROM f", "{'Ab': 1}"],
  ["CREATE TABLE k (ms MAP(STRUCT(a INTEGER), INTEGER), ml MAP(INTEGER[], INTEGER))", "ok"],
  ["INSERT INTO k VALUES (MAP {{'a': 1}: 1, {'a': 2}: 2}, MAP {[1]: 1, [1, 2]: 2})", "1"],
  ["SELECT ms::VARCHAR || ' ' || ml::VARCHAR FROM k", "{{'a': 1}=1, {'a': 2}=2} {[1]=1, [1, 2]=2}"],
];

// ---------------------------------------------------------------------------
// P36: ENUM refuses a non-member. A case variant of a member is refused too (recorded, not
// assumed: the exact-member rule of Decision 3 is sound either way).

export const enumCases: readonly Case[] = [
  ["CREATE TABLE e (v ENUM('a', 'b'))", "ok"],
  ["INSERT INTO e VALUES ('a'), ('b')", "2"],
  [
    "INSERT INTO e VALUES ('c')",
    "error Conversion Error: Could not convert string 'c' to ENUM('a', 'b')",
  ],
  [
    "INSERT INTO e VALUES ('A')",
    "error Conversion Error: Could not convert string 'A' to ENUM('a', 'b')",
  ],
];

// ---------------------------------------------------------------------------
// P44: the getRowObjectsJS() representation of every type of Decision 2.

/** One column per type of Decision 2 and the SQL value inserted into it. */
export const representationColumns: readonly (readonly [string, string, string])[] = [
  ["tinyint", "TINYINT", "-128"],
  ["utinyint", "UTINYINT", "255"],
  ["smallint", "SMALLINT", "-32768"],
  ["usmallint", "USMALLINT", "65535"],
  ["integer", "INTEGER", "-2147483648"],
  ["uinteger", "UINTEGER", "4294967295"],
  ["bigint", "BIGINT", "'-9223372036854775808'"],
  ["ubigint", "UBIGINT", "'18446744073709551615'"],
  ["hugeint", "HUGEINT", "'-170141183460469231731687303715884105728'"],
  ["uhugeint", "UHUGEINT", "'340282366920938463463374607431768211455'"],
  ["decimal", "DECIMAL(5,2)", "123.45"],
  ["wide", "DECIMAL(38,0)", `'${"9".repeat(38)}'`],
  ["float", "FLOAT", "1.5"],
  ["double", "DOUBLE", "'nan'"],
  ["boolean", "BOOLEAN", "true"],
  ["varchar", "VARCHAR", "'v'"],
  ["uuid", "UUID", "'00000000-0000-0000-0000-000000000001'"],
  ["enum", "ENUM('a', 'b')", "'b'"],
  ["blob", "BLOB", "'\\x01\\x02'::BLOB"],
  ["date", "DATE", "'2020-02-29'"],
  ["time", "TIME", "'24:00:00'"],
  ["timestamp", "TIMESTAMP", "'2020-02-29 01:02:03.456789'"],
  ["timestamptz", "TIMESTAMPTZ", "'2020-02-29 01:02:03+00'"],
  ["interval", "INTERVAL", "INTERVAL '1 month 2 days 3 microseconds'"],
  ["union", "UNION(n INTEGER, s VARCHAR)", "union_value(s := 'x')"],
  ["list", "INTEGER[]", "[1, NULL]"],
  ["array", "INTEGER[2]", "[NULL, 2]"],
  ["struct", 'STRUCT(Ab INTEGER, "x y" VARCHAR)', "{'ab': 1, 'x y': NULL}"],
  ["map", "MAP(VARCHAR, INTEGER)", "MAP {'k2': 2, 'k1': NULL}"],
];

/** The row of `representationColumns` read with `getRowObjectsJS()`. */
export const representationProbe = async (
  connection: DuckDBConnection,
): Promise<Record<string, unknown>> => {
  await connection.run(
    `CREATE TABLE p (${representationColumns.map(([name, type]) => `"${name}" ${type}`).join(", ")})`,
  );
  await connection.run(
    `INSERT INTO p VALUES (${representationColumns.map(([, , value]) => value).join(", ")})`,
  );
  const [row] = (await connection.runAndReadAll("SELECT * FROM p")).getRowObjectsJS();
  const blob: unknown = row?.["blob"];
  // The client returns a Buffer, a Uint8Array subclass: compare it as a plain Uint8Array.
  return { ...row, blob: blob instanceof Uint8Array ? Uint8Array.from(blob) : blob };
};

export const expectedRepresentations: Readonly<Record<string, unknown>> = {
  array: [null, 2],
  bigint: -9223372036854775808n,
  blob: new Uint8Array([1, 2]),
  boolean: true,
  date: new Date("2020-02-29T00:00:00.000Z"),
  decimal: 123.45,
  double: Number.NaN,
  enum: "b",
  float: 1.5,
  hugeint: -(2n ** 127n),
  integer: -2147483648,
  interval: { days: 2, micros: 3n, months: 1 },
  list: [1, null],
  map: [
    { key: "k2", value: 2 },
    { key: "k1", value: null },
  ],
  smallint: -32768,
  struct: { Ab: 1, "x y": null },
  time: 86_400_000_000n,
  timestamp: new Date("2020-02-29T01:02:03.456Z"),
  timestamptz: new Date("2020-02-29T01:02:03.000Z"),
  tinyint: -128,
  ubigint: 18446744073709551615n,
  uhugeint: 2n ** 128n - 1n,
  uinteger: 4294967295,
  union: { tag: "s", value: "x" },
  usmallint: 65535,
  utinyint: 255,
  uuid: "00000000-0000-0000-0000-000000000001",
  varchar: "v",
  wide: 1e38,
};

/** An infinite DATE fails `getRowObjectsJS()`: `ok`, or `error <first line of the message>`. */
export const infiniteDateProbe = async (connection: DuckDBConnection): Promise<string> => {
  try {
    (await connection.runAndReadAll("SELECT 'infinity'::DATE AS d")).getRowObjectsJS();
    return "ok";
  } catch (cause) {
    return `error ${(cause instanceof Error ? cause.message : String(cause)).split("\n")[0]}`;
  }
};

export const expectedInfiniteDate = "error DATE value out of range for JS Date: 2147483647 days";
