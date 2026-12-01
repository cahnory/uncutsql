// Native probes P33–P44 of ADR 0015, Decision 11 (DuckDB semantic resolution). Numbers
// are read back as VARCHAR. `tests/native.test.ts` compares each observation with the expected
// value recorded here. The results are recorded in docs/dialects-poc.md (DIA-14-28 to DIA-14-30).
// The default tables below are shared with tests/semantic-columns.test.ts, which checks that the
// resolver calls each usable default usable and each counterpart not usable.
import type { DuckDBConnection } from "@duckdb/node-api";

import { primitiveMappings } from "../../src/semantic/column-type.ts";
import { usableDefaultFunctions } from "../../src/semantic/columns.ts";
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
// P37: nullability and omission. Omission with and without NOT NULL, explicit NULL with a
// default, a primary key updated to NULL, DEFAULT VALUES, and `is_nullable` per column.

/** The `is_nullable` of each column of a table, as `name=YES|NO` in column order. */
export const isNullable = (table: string): string =>
  `SELECT string_agg(column_name || '=' || is_nullable, ',' ORDER BY ordinal_position) FROM information_schema.columns WHERE table_name = '${table}'`;

export const nullabilityTable =
  "CREATE TABLE o (id INTEGER PRIMARY KEY, a INTEGER NOT NULL, b INTEGER, c INTEGER DEFAULT 5, d INTEGER NOT NULL DEFAULT 7, u INTEGER UNIQUE)";

const notNullFailed = (column: string): string =>
  `error Constraint Error: NOT NULL constraint failed: o.${column}`;

export const nullabilityCases: readonly Case[] = [
  [nullabilityTable, "ok"],
  [isNullable("o"), "id=NO,a=NO,b=YES,c=YES,d=NO,u=YES"],
  ["INSERT INTO o (id) VALUES (1)", notNullFailed("a")],
  ["INSERT INTO o (id, a) VALUES (1, 1)", "1"],
  [
    "SELECT (b IS NULL)::VARCHAR || ',' || c::VARCHAR || ',' || d::VARCHAR || ',' || (u IS NULL)::VARCHAR FROM o",
    "true,5,7,true",
  ],
  ["INSERT INTO o (id, a, c) VALUES (2, 1, NULL)", "1"],
  ["SELECT (c IS NULL)::VARCHAR FROM o WHERE id = 2", "true"],
  ["INSERT INTO o (id, a, d) VALUES (3, 1, NULL)", notNullFailed("d")],
  ["UPDATE o SET id = NULL WHERE id = 1", notNullFailed("id")],
  ["UPDATE o SET a = NULL WHERE id = 1", notNullFailed("a")],
  ["UPDATE o SET b = NULL, c = NULL WHERE id = 1", "1"],
  ["CREATE TABLE dv (x INTEGER DEFAULT 1, y VARCHAR)", "ok"],
  ["INSERT INTO dv DEFAULT VALUES", "1"],
  ["SELECT x::VARCHAR || ',' || (y IS NULL)::VARCHAR FROM dv", "1,true"],
];

// ---------------------------------------------------------------------------
// P38: the literal table of Decision 3. Each usable default stores its value on omission; each
// non-usable counterpart creates and fails at insert. Conservative rows store a value, but the
// resolver cannot prove it from the model, so they are not usable either.

/** A row of the literal table: a column type, its usable defaults and its failing counterparts. */
export interface LiteralRow {
  /** Non-usable defaults that create and fail at insert, with the error. */
  readonly failing: readonly (readonly [sql: string, error: string])[];
  readonly type: string;
  /** Usable defaults and the value each stores, read back as VARCHAR. */
  readonly usable: readonly (readonly [sql: string, stored: string])[];
}

/**
 * The literal type DuckDB gives an integer numeral, as its conversion errors name it: the
 * smallest of INT32, INT64, INT128 and UINT128 that holds it, else BIGNUM. The parser folds a
 * leading `-` into the numeral.
 */
const literalPhysical = (value: bigint): string =>
  value >= -(2n ** 31n) && value < 2n ** 31n
    ? "INT32"
    : value >= -(2n ** 63n) && value < 2n ** 63n
      ? "INT64"
      : value >= -(2n ** 127n) && value < 2n ** 127n
        ? "INT128"
        : value >= 0n && value < 2n ** 128n
          ? "UINT128"
          : "BIGNUM";

const integerOverflow = (name: (typeof integerNames)[number], value: bigint): string => {
  const source = literalPhysical(value);
  return source === "BIGNUM"
    ? `error Conversion Error: BIGNUM value ${value} is out of range for type ${physicalNames[name]}`
    : `error Conversion Error: Type ${source} with value ${value} can't be cast because the value is out of range for the destination type ${physicalNames[name]}`;
};

const integerRow = (name: (typeof integerNames)[number]): LiteralRow => {
  const { maximum, minimum } = primitiveMappings[name].domain;
  const above = BigInt(maximum) + 1n;
  // Below an unsigned minimum, -1 is enough.
  const below = BigInt(minimum) - 1n;
  return {
    failing: [
      [String(above), integerOverflow(name, above)],
      [String(below), integerOverflow(name, below)],
    ],
    type: name.toUpperCase(),
    usable: [
      [maximum, maximum],
      [minimum, minimum],
    ],
  };
};

const uuidA = "00000000-0000-0000-0000-00000000000a";
const uuidB = "00000000-0000-0000-0000-00000000000b";
const repeatedKey = "error Invalid Input Error: Map keys must be unique.";

export const literalRows: readonly LiteralRow[] = [
  ...integerNames.map(integerRow),
  {
    failing: [
      [
        "999.995",
        'error Conversion Error: Casting value "999.995" to type DECIMAL(5,2) failed: value is out of range!',
      ],
      ["1000", "error Conversion Error: Could not cast value 1000 to DECIMAL(5,2)"],
    ],
    type: "DECIMAL(5,2)",
    usable: [
      ["-999.994", "-999.99"],
      ["+0.005", "0.01"],
    ],
  },
  {
    failing: [
      [
        "1e39",
        "error Conversion Error: Type DOUBLE with value 1e+39 can't be cast because the value is out of range for the destination type FLOAT",
      ],
    ],
    type: "FLOAT",
    usable: [
      ["3.4e38", "3.4e+38"],
      ["-0", "0.0"],
    ],
  },
  {
    failing: [["'abc'", "error Conversion Error: Could not convert string 'abc' to DOUBLE"]],
    type: "DOUBLE",
    usable: [["1.5e300", "1.5e+300"]],
  },
  {
    failing: [["'maybe'", "error Conversion Error: Could not convert string 'maybe' to BOOL"]],
    type: "BOOLEAN",
    usable: [["FALSE", "false"]],
  },
  {
    failing: [
      ["CAST('x' AS INTEGER)", "error Conversion Error: Could not convert string 'x' to INT32"],
    ],
    type: "VARCHAR",
    usable: [
      ["'abc'", "abc"],
      ["''", ""],
    ],
  },
  {
    failing: [
      [
        "'\\xZZ'",
        'error Conversion Error: Invalid hex escape code encountered in string -> blob conversion of string "\\xZZ": \\xZZ',
      ],
    ],
    type: "BLOB",
    usable: [["'ab'", "ab"]],
  },
  {
    failing: [
      ["'not-a-uuid'", "error Conversion Error: Could not convert string 'not-a-uuid' to UUID"],
    ],
    type: "UUID",
    usable: [["'0123ABCD-0000-0000-0000-000000000001'", "0123abcd-0000-0000-0000-000000000001"]],
  },
  {
    failing: [["'c'", "error Conversion Error: Could not convert string 'c' to ENUM('a', 'b')"]],
    type: "ENUM('a', 'b')",
    usable: [["'b'", "b"]],
  },
  {
    failing: [
      ["'2020-02-30'", 'error Conversion Error: date field value out of range: "2020-02-30"'],
      ["'2021-02-29'", 'error Conversion Error: date field value out of range: "2021-02-29"'],
    ],
    type: "DATE",
    usable: [
      ["'2020-02-29'", "2020-02-29"],
      ["DATE '0001-01-01'", "0001-01-01"],
      ["'9999-12-31'", "9999-12-31"],
    ],
  },
  {
    failing: [
      [
        "'24:00:01'",
        'error Conversion Error: time field value out of range: "24:00:01", expected format is ([YYYY-MM-DD ]HH:MM:SS[.MS])',
      ],
    ],
    type: "TIME",
    usable: [
      ["'23:59:59.999999'", "23:59:59.999999"],
      ["TIME '00:00:00'", "00:00:00"],
    ],
  },
  {
    failing: [
      [
        "'2020-02-29 24:00:01'",
        'error Conversion Error: timestamp field value out of range: "2020-02-29 24:00:01"',
      ],
    ],
    type: "TIMESTAMP",
    usable: [
      ["'2020-02-29 23:59:59.5'", "2020-02-29 23:59:59.5"],
      ["TIMESTAMP '2020-01-01 00:00:00'", "2020-01-01 00:00:00"],
    ],
  },
  {
    failing: [
      [
        "'2020-02-30 00:00:00'",
        'error Conversion Error: timestamp field value out of range: "2020-02-30 00:00:00"',
      ],
    ],
    type: "TIMESTAMPTZ",
    usable: [
      ["'2020-02-29 01:02:03'", "2020-02-29 01:02:03+00"],
      ["TIMESTAMPTZ '2020-02-29 01:02:03'", "2020-02-29 01:02:03+00"],
    ],
  },
  {
    failing: [["'abc'", "error Conversion Error: Could not convert string 'abc' to INTERVAL"]],
    type: "INTERVAL",
    usable: [],
  },
  {
    failing: [
      [
        "[1]",
        "error Conversion Error: Type INTEGER[] can't be cast as UNION(n INTEGER, s VARCHAR). INTEGER[] can't be implicitly cast to any of the union member types: INTEGER, VARCHAR",
      ],
    ],
    type: "UNION(n INTEGER, s VARCHAR)",
    usable: [],
  },
  {
    failing: [
      ["['a']", "error Conversion Error: Could not convert string 'a' to INT32"],
      ["[1, 'a']", "error Conversion Error: Could not convert string 'a' to INT32"],
    ],
    type: "INTEGER[]",
    usable: [
      ["[1, NULL]", "[1, NULL]"],
      ["[]", "[]"],
    ],
  },
  {
    failing: [
      [
        "[1, 2, 3]",
        "error Conversion Error: Cannot cast list with length 3 to array with length 2",
      ],
      [
        "[300, 1]",
        "error Conversion Error: Type INT32 with value 300 can't be cast because the value is out of range for the destination type INT8",
      ],
    ],
    type: "TINYINT[2]",
    usable: [["[NULL, 2]", "[NULL, 2]"]],
  },
  {
    failing: [["{'x': 'a'}", "error Conversion Error: Could not convert string 'a' to INT32"]],
    type: "STRUCT(x INTEGER, y VARCHAR)",
    usable: [
      ["{'X': 1}", "{'x': 1, 'y': NULL}"],
      ["{'y': 'b', 'x': NULL}", "{'x': NULL, 'y': b}"],
    ],
  },
  {
    failing: [
      ["MAP {'k': 1, 'k': 2}", repeatedKey],
      ["MAP {NULL: 1}", "error Invalid Input Error: Map keys can not be NULL."],
      ["MAP {'k': 'v'}", "error Conversion Error: Could not convert string 'v' to INT32"],
    ],
    type: "MAP(VARCHAR, INTEGER)",
    usable: [
      ["MAP {'k': 1, 'K': NULL}", "{k=1, K=NULL}"],
      ["MAP {}", "{}"],
    ],
  },
  // Map keys compare as stored values.
  {
    failing: [[`MAP {'${uuidA}': 1, '${uuidA.toUpperCase()}': 2}`, repeatedKey]],
    type: "MAP(UUID, INTEGER)",
    usable: [[`MAP {'${uuidA}': 1, '${uuidB}': 2}`, `{${uuidA}=1, ${uuidB}=2}`]],
  },
  {
    failing: [["MAP {1.001: 1, 1.002: 2}", repeatedKey]],
    type: "MAP(DECIMAL(5,2), INTEGER)",
    usable: [["MAP {1.01: 1, 1.02: 2}", "{1.01=1, 1.02=2}"]],
  },
  {
    failing: [["MAP {1: 1, +1: 2}", repeatedKey]],
    type: "MAP(INTEGER, INTEGER)",
    usable: [["MAP {1: 1, -1: 2}", "{1=1, -1=2}"]],
  },
  {
    failing: [["MAP {'00:00:00': 1, '00:00:00.000': 2}", repeatedKey]],
    type: "MAP(TIME, INTEGER)",
    usable: [["MAP {'00:00:00': 1, '00:00:00.5': 2}", "{'00:00:00'=1, '00:00:00.5'=2}"]],
  },
  {
    failing: [
      [
        "[{'l': [1], 'm': MAP {}}]",
        "error Conversion Error: Cannot cast list with length 1 to array with length 2",
      ],
    ],
    type: "STRUCT(l INTEGER[2], m MAP(VARCHAR, DATE))[]",
    usable: [
      [
        "[{'l': [1, NULL], 'm': MAP {'a': '2020-01-01'}}, NULL]",
        "[{'l': [1, NULL], 'm': {a=2020-01-01}}, NULL]",
      ],
    ],
  },
];

/** Defaults that store a value on omission but that the resolver does not prove: not usable. */
export const conservativeDefaults: readonly (readonly [
  type: string,
  sql: string,
  stored: string,
])[] = [
  ["INTEGER", "1.5", "2"],
  ["INTEGER", "1e2", "100"],
  ["INTEGER", "'1'", "1"],
  ["INTEGER", "CAST(1 AS INTEGER)", "1"],
  ["DECIMAL(5,2)", "1e2", "100.00"],
  ["FLOAT", "1e-40", "1e-40"],
  ["BOOLEAN", "1", "true"],
  ["VARCHAR", "1", "1"],
  ["BLOB", "'\\x41'", "A"],
  ["UUID", "'0123abcd000000000000000000000001'", "0123abcd-0000-0000-0000-000000000001"],
  ["DATE", "'infinity'", "infinity"],
  ["TIME", "'24:00:00'", "24:00:00"],
  ["TIMESTAMP", "DATE '2020-01-01'", "2020-01-01 00:00:00"],
  ["TIMESTAMP", "'2020-01-01T00:00:00'", "2020-01-01 00:00:00"],
  ["TIMESTAMPTZ", "'2020-01-01 00:00:00+00'", "2020-01-01 00:00:00+00"],
  ["INTERVAL", "'1 day'", "1 day"],
  ["STRUCT(x INTEGER)", "{'x': 1, 'z': 2}", "{'x': 1}"],
  ["MAP(BOOLEAN, INTEGER)", "MAP {TRUE: 1}", "{true=1}"],
  ["TINYINT[]", "[1.5]", "[2]"],
];

/**
 * The P38 cases: each usable default and conservative default stores, each counterpart fails.
 * `TIMESTAMPTZ` values read back in the session time zone, set to UTC.
 */
export const literalCases: readonly Case[] = [
  ["SET TimeZone = 'UTC'", "ok"],
  ...literalRows.flatMap(({ failing, type, usable }, row): Case[] => [
    ...usable.flatMap(([sql, stored], index): Case[] => [
      [`CREATE TABLE l${row}_${index} (k INTEGER, v ${type} DEFAULT ${sql})`, "ok"],
      [`INSERT INTO l${row}_${index} (k) VALUES (1)`, "1"],
      [`SELECT v::VARCHAR FROM l${row}_${index}`, stored],
    ]),
    ...failing.flatMap(([sql, error], index): Case[] => [
      [`CREATE TABLE u${row}_${index} (k INTEGER, v ${type} DEFAULT ${sql})`, "ok"],
      [`INSERT INTO u${row}_${index} (k) VALUES (1)`, error],
    ]),
  ]),
  ...conservativeDefaults.flatMap(([type, sql, stored], index): Case[] => [
    [`CREATE TABLE c${index} (k INTEGER, v ${type} DEFAULT ${sql})`, "ok"],
    [`INSERT INTO c${index} (k) VALUES (1)`, "1"],
    [`SELECT v::VARCHAR FROM c${index}`, stored],
  ]),
];

// ---------------------------------------------------------------------------
// P39: each pair of the function list stores a non-NULL value on omission.

/** Each pair of `usableDefaultFunctions` as a column type and the default's SQL. */
export const functionPairs: readonly (readonly [type: string, sql: string])[] = Object.entries(
  usableDefaultFunctions,
).flatMap(([type, { calls, keywords }]) => [
  ...keywords.map((keyword) => [type.toUpperCase(), keyword] as const),
  ...calls.map((call) => [type.toUpperCase(), `${call}()`] as const),
]);

export const functionCases: readonly Case[] = functionPairs.flatMap(
  ([type, sql], index): Case[] => [
    [`CREATE TABLE f${index} (k INTEGER, v ${type} NOT NULL DEFAULT ${sql})`, "ok"],
    [`INSERT INTO f${index} (k) VALUES (1), (2)`, "2"],
    [`SELECT count(v)::VARCHAR FROM f${index}`, "2"],
  ],
);

// ---------------------------------------------------------------------------
// P40: generated columns. Insert and update refusals, refused constraints and DEFAULT, NULL
// results, `is_nullable`, a value outside the type, and a unique index.

export const generatedTable =
  "CREATE TABLE g (v INTEGER, g INTEGER GENERATED ALWAYS AS (v + 1), n INTEGER GENERATED ALWAYS AS (NULL) VIRTUAL)";

const generatedInsert = "error Binder Error: Cannot insert into a generated column";
const generatedUpdate =
  'error Binder Error: Cant update column "g" because it is a generated column!';
const generatedConstraint =
  "error Binder Error: Constraints on generated columns are not supported yet";

export const generatedCases: readonly Case[] = [
  [generatedTable, "ok"],
  [isNullable("g"), "v=YES,g=YES,n=YES"],
  ["INSERT INTO g (v) VALUES (1)", "1"],
  ["SELECT g::VARCHAR || ',' || (n IS NULL)::VARCHAR FROM g", "2,true"],
  ["INSERT INTO g (v, g) VALUES (1, 2)", generatedInsert],
  ["INSERT INTO g (v, g) VALUES (1, NULL)", generatedInsert],
  ["INSERT INTO g (v, g) VALUES (1, DEFAULT)", generatedInsert],
  // A positional insert lists only the stored columns.
  [
    "INSERT INTO g VALUES (1, 2, 3)",
    'error Binder Error: table "g" has 1 columns but 3 values were supplied',
  ],
  ["UPDATE g SET g = 5", generatedUpdate],
  ["UPDATE g SET g = NULL", generatedUpdate],
  ["CREATE UNIQUE INDEX gi ON g (g)", "ok"],
  [
    "INSERT INTO g (v) VALUES (1)",
    'error Constraint Error: Duplicate key "g: 2" violates unique constraint.',
  ],
  ["CREATE TABLE r (id INTEGER PRIMARY KEY)", "ok"],
  ["CREATE TABLE g1 (v INTEGER, g INTEGER GENERATED ALWAYS AS (v) NOT NULL)", generatedConstraint],
  ["CREATE TABLE g2 (v INTEGER, g INTEGER GENERATED ALWAYS AS (v) UNIQUE)", generatedConstraint],
  [
    "CREATE TABLE g3 (v INTEGER, g INTEGER GENERATED ALWAYS AS (v) PRIMARY KEY)",
    generatedConstraint,
  ],
  // The refusal names the generated column as the referenced one.
  [
    "CREATE TABLE g4 (v INTEGER, g INTEGER GENERATED ALWAYS AS (v) REFERENCES r (id))",
    'error Binder Error: Failed to create foreign key: referenced column "g" is a generated column',
  ],
  [
    "CREATE TABLE g5 (v INTEGER, g INTEGER GENERATED ALWAYS AS (v), PRIMARY KEY (g))",
    generatedConstraint,
  ],
  [
    "CREATE TABLE g6 (v INTEGER, g INTEGER DEFAULT 1 GENERATED ALWAYS AS (v))",
    'error Parser Error: syntax error at or near "GENERATED"',
  ],
  [
    "CREATE TABLE g7 (v INTEGER, g INTEGER GENERATED ALWAYS AS (v) DEFAULT 1)",
    "error Parser Error: Not allowed to set default on a generated column",
  ],
  ["CREATE TABLE gt (v INTEGER, g TINYINT GENERATED ALWAYS AS (v * 100))", "ok"],
  [
    "INSERT INTO gt (v) VALUES (2)",
    "error Constraint Error: Incorrect value for generated column 'g TINYINT AS (CAST((v * 100) AS TINYINT))' : Type INT32 with value 200 can't be cast because the value is out of range for the destination type INT8",
  ],
];

// ---------------------------------------------------------------------------
// P41: keys (fact 9). Several NULLs under UNIQUE, unique-index enforcement, refused nested-type
// keys and indexes.

const invalidKeyType = (type: string): string =>
  `error Invalid type Error: Invalid Type [${type}]: Invalid type for index key.`;

export const semanticKeyCases: readonly Case[] = [
  ["CREATE TABLE k (id INTEGER PRIMARY KEY, u INTEGER UNIQUE, a INTEGER)", "ok"],
  ["INSERT INTO k VALUES (1, NULL, 1), (2, NULL, 2)", "2"],
  ["SELECT count(*)::VARCHAR FROM k WHERE u IS NULL", "2"],
  [
    "INSERT INTO k VALUES (3, 1, 3), (4, 1, 4)",
    'error Constraint Error: PRIMARY KEY or UNIQUE constraint violation: duplicate key "1"',
  ],
  ["CREATE UNIQUE INDEX ka ON k (a)", "ok"],
  [
    "INSERT INTO k VALUES (5, NULL, 1)",
    'error Constraint Error: Duplicate key "a: 1" violates unique constraint.',
  ],
  ["CREATE TABLE kl (tags INTEGER[] PRIMARY KEY)", invalidKeyType("INTEGER[]")],
  ["CREATE TABLE ku (s STRUCT(a INTEGER) UNIQUE)", invalidKeyType("STRUCT(a INTEGER)")],
  ["CREATE TABLE kn (m MAP(VARCHAR, INTEGER), l VARCHAR[3])", "ok"],
  ["CREATE UNIQUE INDEX knm ON kn (m)", invalidKeyType("MAP(VARCHAR, INTEGER)")],
  ["CREATE INDEX knl ON kn (l)", invalidKeyType("VARCHAR[3]")],
];

// ---------------------------------------------------------------------------
// P42: foreign-key eligibility (fact 10). A unique constraint, a permutation, a unique index
// alone, a view, an implicit target, type pairs, a self-reference and NULL. No pair of distinct
// types is accepted, DECIMAL precisions included.

const noKey = (table: string, columns: string): string =>
  `error Binder Error: Failed to create foreign key: referenced table "${table}" does not have a primary key or unique constraint on the columns ${columns}`;

const incompatible = (parent: string, child: string): string =>
  `error Binder Error: Failed to create foreign key: incompatible types between column "id" ("${parent}") and column "p" ("${child}")`;

export const semanticForeignKeyCases: readonly Case[] = [
  ["CREATE TABLE fp (a INTEGER, b INTEGER, u INTEGER UNIQUE, x INTEGER, PRIMARY KEY (a, b))", "ok"],
  ["CREATE UNIQUE INDEX fpx ON fp (x)", "ok"],
  ["CREATE TABLE fu (u INTEGER REFERENCES fp (u))", "ok"],
  ["INSERT INTO fu VALUES (NULL)", "1"],
  ["CREATE TABLE fc (a INTEGER, b INTEGER, FOREIGN KEY (a, b) REFERENCES fp (a, b))", "ok"],
  [
    "CREATE TABLE fq (a INTEGER, b INTEGER, FOREIGN KEY (b, a) REFERENCES fp (b, a))",
    noKey("fp", "b,a"),
  ],
  ["CREATE TABLE fx (x INTEGER REFERENCES fp (x))", noKey("fp", "x")],
  ["CREATE VIEW fv AS SELECT u FROM fp", "ok"],
  [
    "CREATE TABLE fw (u INTEGER REFERENCES fv (u))",
    "error Binder Error: cannot reference a VIEW with a FOREIGN KEY",
  ],
  ["CREATE TABLE fn (v INTEGER)", "ok"],
  [
    "CREATE TABLE fi (v INTEGER REFERENCES fn)",
    'error Binder Error: Failed to create foreign key: there is no primary key for referenced table "fn"',
  ],
  ["CREATE TABLE fs (id INTEGER PRIMARY KEY, parent INTEGER REFERENCES fs (id))", "ok"],
  // A self-reference is checked against the rows stored before the statement.
  [
    "INSERT INTO fs VALUES (1, NULL), (2, 1)",
    'error Constraint Error: Violates foreign key constraint because key "id: 1" does not exist in the referenced table',
  ],
  ["INSERT INTO fs VALUES (1, NULL)", "1"],
  ["INSERT INTO fs VALUES (2, 1)", "1"],
  ["CREATE TABLE fb (id BIGINT PRIMARY KEY)", "ok"],
  ["CREATE TABLE ft1 (p INTEGER REFERENCES fb (id))", incompatible("BIGINT", "INTEGER")],
  ["CREATE TABLE fh (id INTEGER PRIMARY KEY)", "ok"],
  ["CREATE TABLE ft2 (p BIGINT REFERENCES fh (id))", incompatible("INTEGER", "BIGINT")],
  ["CREATE TABLE fd (id DECIMAL(10, 2) PRIMARY KEY)", "ok"],
  [
    "CREATE TABLE ft3 (p DECIMAL(12, 2) REFERENCES fd (id))",
    incompatible("DECIMAL(10,2)", "DECIMAL(12,2)"),
  ],
  ["CREATE TABLE fv1 (id VARCHAR PRIMARY KEY)", "ok"],
  ["CREATE TABLE ft4 (p UUID REFERENCES fv1 (id))", incompatible("VARCHAR", "UUID")],
];

// ---------------------------------------------------------------------------
// P43: name resolution (fact 11). `current_schema()`, `search_path`, unqualified names.

export const nameResolutionCases: readonly Case[] = [
  ["SELECT current_schema()", "main"],
  ["SELECT current_setting('search_path')", ""],
  ["CREATE SCHEMA analytics", "ok"],
  ["CREATE TABLE analytics.x (id INTEGER)", "ok"],
  ["SELECT count(*)::VARCHAR FROM analytics.x", "0"],
  ["SELECT count(*)::VARCHAR FROM x", "error Catalog Error: Table with name x does not exist!"],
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
