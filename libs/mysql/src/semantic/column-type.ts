import { Result } from "effect";

import type {
  SemanticColumnType,
  SemanticDiagnostic,
  SemanticFact,
  SemanticValueDomain,
} from "@uncutsql/core";

import type { TypeNameKey } from "../codecs/type-name.ts";
import { fromDataType, toDataType } from "../model/data-type.ts";
import type { DataType } from "../model/data-type.ts";

/** A diagnostic without its subject. The caller attaches the column subject. */
type ColumnTypeDiagnostic = Omit<SemanticDiagnostic, "subjects">;

export interface ColumnTypeResolution {
  readonly diagnostics: readonly ColumnTypeDiagnostic[];
  readonly type: SemanticColumnType;
}

/** The three facts of a column type, before they are wrapped as known. */
interface Mapping {
  readonly declared: SemanticValueDomain;
  readonly enforcement: "advisory" | "enforced";
  /** Why the domain is opaque: the warning's explanation. Only opaque domains have one. */
  readonly opaqueReason?: string;
  readonly possibleValues: readonly SemanticValueDomain[];
}

type MappingOf = (type: DataType) => Mapping;

const known = <T>(value: T): SemanticFact<T> => ({ status: "known", value });
const unknown = { status: "unknown" } as const;

/** A strict column: every stored value belongs to the declared domain. */
const strict = (domain: SemanticValueDomain): Mapping => ({
  declared: domain,
  enforcement: "enforced",
  possibleValues: [domain],
});

const fixed =
  (domain: SemanticValueDomain): MappingOf =>
  () =>
    strict(domain);

const isUnsigned = (type: DataType): boolean => "unsigned" in type && type.unsigned === true;

const integers =
  (signed: SemanticValueDomain, unsignedDomain: SemanticValueDomain): MappingOf =>
  (type) =>
    strict(isUnsigned(type) ? unsignedDomain : signed);

const tinyint = {
  kind: "integer",
  maximum: "127",
  minimum: "-128",
  precision: { digits: 8, radix: 2 },
} as const satisfies SemanticValueDomain;
const tinyintUnsigned = {
  kind: "integer",
  maximum: "255",
  minimum: "0",
  precision: { digits: 8, radix: 2 },
} as const satisfies SemanticValueDomain;
const smallint = {
  kind: "integer",
  maximum: "32767",
  minimum: "-32768",
  precision: { digits: 16, radix: 2 },
} as const satisfies SemanticValueDomain;
const smallintUnsigned = {
  kind: "integer",
  maximum: "65535",
  minimum: "0",
  precision: { digits: 16, radix: 2 },
} as const satisfies SemanticValueDomain;
const mediumint = {
  kind: "integer",
  maximum: "8388607",
  minimum: "-8388608",
  precision: { digits: 24, radix: 2 },
} as const satisfies SemanticValueDomain;
const mediumintUnsigned = {
  kind: "integer",
  maximum: "16777215",
  minimum: "0",
  precision: { digits: 24, radix: 2 },
} as const satisfies SemanticValueDomain;
const integer = {
  kind: "integer",
  maximum: "2147483647",
  minimum: "-2147483648",
  precision: { digits: 32, radix: 2 },
} as const satisfies SemanticValueDomain;
const integerUnsigned = {
  kind: "integer",
  maximum: "4294967295",
  minimum: "0",
  precision: { digits: 32, radix: 2 },
} as const satisfies SemanticValueDomain;
const bigint = {
  kind: "integer",
  maximum: "9223372036854775807",
  minimum: "-9223372036854775808",
  precision: { digits: 64, radix: 2 },
} as const satisfies SemanticValueDomain;
const bigintUnsigned = {
  kind: "integer",
  maximum: "18446744073709551615",
  minimum: "0",
  precision: { digits: 64, radix: 2 },
} as const satisfies SemanticValueDomain;
const year = {
  kind: "integer",
  maximum: "2155",
  minimum: "0",
} as const satisfies SemanticValueDomain;
const real = {
  kind: "real",
  precision: { digits: 24, radix: 2 },
} as const satisfies SemanticValueDomain;
const doublePrecision = {
  kind: "real",
  precision: { digits: 53, radix: 2 },
} as const satisfies SemanticValueDomain;
// No `nonFinite` on either real domain: MySQL refuses NaN and infinities (ADR 0065 Decision 9.3).
const text = { kind: "text" } as const satisfies SemanticValueDomain;
const boolean = { kind: "boolean" } as const satisfies SemanticValueDomain;
const binary = { kind: "binary" } as const satisfies SemanticValueDomain;
const date = { kind: "date" } as const satisfies SemanticValueDomain;
const timestamp = { kind: "timestamp" } as const satisfies SemanticValueDomain;
const json = { kind: "json" } as const satisfies SemanticValueDomain;
const opaque = { kind: "opaque" } as const satisfies SemanticValueDomain;

/** The largest magnitude of `DECIMAL(digits, scale)`, `10^(digits−scale) − 10^−scale`, exactly. */
const decimalLimit = (digits: number, scale: number): string => {
  const whole = digits === scale ? "0" : "9".repeat(digits - scale);
  return scale === 0 ? whole : `${whole}.${"9".repeat(scale)}`;
};

const decimal = (type: Extract<DataType, { readonly name: "decimal" }>): Mapping => {
  const limit = decimalLimit(type.precision, type.scale);
  return strict({
    kind: "decimal",
    maximum: limit,
    minimum: `-${limit}`,
    precision: { digits: type.precision, radix: 10, scale: type.scale },
  });
};

/**
 * Under the asserted strict `sql_mode`, an `enum` column stores only its members. A hand-written
 * model can repeat one, which MySQL refuses; the domain's values are unique.
 */
const enumeration = (type: Extract<DataType, { readonly name: "enum" | "set" }>): Mapping =>
  strict({ kind: "text", values: [...new Set(type.values)] });

/**
 * MySQL CHAR and VARCHAR lengths count characters, hence code points, not bytes. Zero is accepted
 * and holds only the empty text; core represents that bound as a value set because maxLength is
 * positive (ADR 0065 Decision 9.1).
 */
const sizedText = (type: Extract<DataType, { readonly name: "char" | "varchar" }>): Mapping =>
  strict(
    type.length === 0 ? { kind: "text", values: [""] } : { kind: "text", maxLength: type.length },
  );

const time: MappingOf = () => ({
  declared: opaque,
  enforcement: "enforced",
  opaqueReason: "MySQL TIME values range from -838:59:59 to 838:59:59",
  possibleValues: [opaque],
});

/**
 * The semantic domain of each type name (ADR 0011, Decision 1). Modifiers that do not change the
 * domain are dropped, except `precision` and `scale` of `decimal` and the code-point length of
 * `char` and `varchar` (ADR 0065, Decision 9). `satisfies` makes a name added to `typeNames` fail
 * to compile until it is mapped.
 */
export const columnTypeMappings = {
  bigint: integers(bigint, bigintUnsigned),
  binary: fixed(binary),
  blob: fixed(binary),
  boolean: (): Mapping => ({
    declared: boolean,
    enforcement: "advisory",
    possibleValues: [tinyint],
  }),
  char: (type) => sizedText(type as Extract<DataType, { readonly name: "char" | "varchar" }>),
  date: fixed(date),
  datetime: fixed(timestamp),
  decimal: (type) => decimal(type as Extract<DataType, { readonly name: "decimal" }>),
  double: fixed(doublePrecision),
  enum: (type) => enumeration(type as Extract<DataType, { readonly name: "enum" | "set" }>),
  float: fixed(real),
  int: integers(integer, integerUnsigned),
  json: fixed(json),
  longblob: fixed(binary),
  longtext: fixed(text),
  mediumblob: fixed(binary),
  mediumint: integers(mediumint, mediumintUnsigned),
  mediumtext: fixed(text),
  set: fixed(text),
  smallint: integers(smallint, smallintUnsigned),
  text: fixed(text),
  time,
  timestamp: fixed(timestamp),
  tinyblob: fixed(binary),
  tinyint: integers(tinyint, tinyintUnsigned),
  tinytext: fixed(text),
  varbinary: fixed(binary),
  varchar: (type) => sizedText(type as Extract<DataType, { readonly name: "char" | "varchar" }>),
  year: fixed(year),
} satisfies Record<TypeNameKey, MappingOf>;

/** `format_type`-style spelling of a model value, such as `TIME(3)`. */
const formatDataType = (type: DataType): string =>
  `${type.name.toUpperCase()}${"fsp" in type ? `(${type.fsp})` : ""}`;

/** The canonical model value of a JSON-restored `dataType`, or the reason it is refused. */
const canonicalDataType = (
  value: unknown,
): Result.Result<DataType, { readonly message: string }> => {
  if (value === null) {
    return Result.fail({ message: "the column data type is missing" });
  }
  const type = fromDataType(value);
  if (Result.isFailure(type)) {
    return Result.fail(type.failure);
  }
  const model = toDataType(type.success);
  return Result.isFailure(model) ? Result.fail(model.failure) : Result.succeed(model.success);
};

/**
 * Resolves a MySQL column's `dataType` (the model value, possibly JSON-restored) to its semantic
 * type. The resolver is pure and never parses SQL. Opaque types and invalid values produce a
 * diagnostic for the caller to attach to the column.
 */
export const resolveColumnType = (dataType: unknown): ColumnTypeResolution => {
  const model = canonicalDataType(dataType);
  if (Result.isFailure(model)) {
    return {
      diagnostics: [
        {
          code: "mysql.type.invalid",
          message: `Column type is invalid: ${model.failure.message}. Correct the column type declaration.`,
          severity: "error",
        },
      ],
      type: { declared: unknown, enforcement: unknown, possibleValues: unknown },
    };
  }
  const type = model.success;
  const mapping = columnTypeMappings[type.name](type);
  return {
    diagnostics:
      mapping.opaqueReason === undefined
        ? []
        : [
            {
              code: "mysql.type.opaque",
              message: `Column type ${formatDataType(type)} has no semantic domain: ${mapping.opaqueReason}. Configure a qualified column type override in the mapper profile.`,
              severity: "warning",
            },
          ],
    type: {
      declared: known(mapping.declared),
      enforcement: known(mapping.enforcement),
      possibleValues: known(mapping.possibleValues),
    },
  };
};
