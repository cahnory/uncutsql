// Written values and whether the generated schemas accept them (ADR 0052 Decisions 3 and 4), run
// against every runtime generator. Exported in development only as
// `@uncutsql/typescript/limit-values`.
import { typeScriptApplicationContract } from "@uncutsql/typescript";
import type {
  TypeScriptApplicationSchema,
  TypeScriptColumn,
  TypeScriptLimits,
  TypeScriptNonFinite,
  TypeScriptNonNullValueType,
} from "@uncutsql/typescript";

const table = { catalog: "main", name: "limits" };

const string = { kind: "primitive", name: "string" } as const;
const bigint = { kind: "primitive", name: "bigint" } as const;
const number = (...nonFinite: TypeScriptNonFinite[]) => ({
  kind: "primitive" as const,
  name: "number" as const,
  ...(nonFinite.length > 0 && { nonFinite }),
});

/** Writes carry the limits; the select value is the plain base. */
const column = (
  name: string,
  value: Extract<TypeScriptNonNullValueType, { readonly kind: "primitive" }>,
  limits?: TypeScriptLimits,
): TypeScriptColumn => {
  const write = {
    allowed: true,
    omission: "allowed",
    value: limits === undefined ? value : { kind: "limited" as const, limits, value },
  } as const;
  return {
    database: { declared: { status: "unknown" } },
    identity: { key: name, table },
    insert: write,
    propertyName: name,
    select: value,
    update: write,
  };
};

const decimal = (digits: number, scale: number) => ({ decimal: { digits, scale } });
const int64 = { maximum: "9223372036854775807", minimum: "-9223372036854775808" };

/** One mapped table. Every insert column is omittable, so a row parses as `{ [column]: value }`. */
export const limitSchema: TypeScriptApplicationSchema = {
  brand: { kind: "string", name: "~uncutsql/brand" },
  contract: typeScriptApplicationContract,
  diagnostics: [],
  dialect: "sqlite",
  namedTypes: [],
  relations: [
    {
      columns: [
        column("smallint", number(), { integer: true, maximum: "32767", minimum: "-32768" }),
        column("int64_number", number(), { integer: true }),
        column("int64_bigint", bigint, int64),
        column("int64_string", string, decimal(19, 0)),
        column("amount_number", number("NaN"), decimal(12, 2)),
        column("amount_string", string, decimal(12, 2)),
        column("small_string", string, decimal(2, 5)),
        column("code", string, { maxLength: 3 }),
        column("any_float", number("NaN", "Infinity", "-Infinity")),
        column("infinite_float", number("Infinity", "-Infinity")),
        column("finite_float", number()),
      ],
      foreignKeys: [],
      identity: table,
      keys: [],
      kind: "table",
      propertyName: "Limits",
      status: "mapped",
    },
  ],
};

export interface LimitRow {
  readonly accepted: boolean;
  readonly column: string;
  readonly value: bigint | number | string;
}

const rows = (
  name: string,
  accepted: readonly LimitRow["value"][],
  refused: readonly LimitRow["value"][],
): LimitRow[] => [
  ...accepted.map((value) => ({ accepted: true, column: name, value })),
  ...refused.map((value) => ({ accepted: false, column: name, value })),
];

export const limitRows: readonly LimitRow[] = [
  ...rows("smallint", [-32768, 0, 32767], [-32769, 32768, 1.5, NaN, Infinity, -Infinity]),
  ...rows(
    "int64_number",
    [Number.MIN_SAFE_INTEGER, 0, Number.MAX_SAFE_INTEGER],
    [-(2 ** 53), 2 ** 53, 1.5, NaN, Infinity, -Infinity],
  ),
  ...rows(
    "int64_bigint",
    [-9223372036854775808n, 0n, 2n ** 53n, 9223372036854775807n],
    [-9223372036854775809n, 9223372036854775808n],
  ),
  // Integer strings are checked on their digits, not on the 64-bit bounds.
  ...rows(
    "int64_string",
    [
      "-9223372036854775808",
      "9223372036854775807",
      "9999999999999999999",
      "+1",
      "00000000000000000000001",
    ],
    ["10000000000000000000", "1.0", ".5", "1e3", "NaN"],
  ),
  ...rows(
    "amount_number",
    [0, 0.3, -99999999.99, 99999999.99, 9999999999.99, NaN],
    [1.005, 0.1 + 0.2, 1e10, -1e10, 1e21, 1.5e-7, Infinity, -Infinity],
  ),
  ...rows(
    "amount_string",
    ["0", "1234567890.12", "000001234567890.12", "+1.5", "-1.5", ".5", "5."],
    [
      "12345678901",
      "1.005",
      "0.30000000000000004",
      "1e10",
      "1.5e-7",
      "NaN",
      "Infinity",
      "",
      "+",
      ".",
      "--1",
      " 1",
      "1 ",
    ],
  ),
  ...rows(
    "small_string",
    ["0", "0.", "0.000", "0.00012", "00.00099", "-.00099"],
    ["1", "5.", "0.001", "0.01", "0.000123"],
  ),
  // "é" is one UTF-16 unit and "😀" two; each is one code point.
  ...rows("code", ["", "abé", "ab😀", "😀😀😀"], ["abcé", "abc😀"]),
  ...rows("any_float", [1.5, NaN, Infinity, -Infinity], []),
  ...rows("infinite_float", [1.5, Infinity, -Infinity], [NaN]),
  ...rows("finite_float", [1.5, 2 ** 53], [NaN, Infinity, -Infinity]),
];
