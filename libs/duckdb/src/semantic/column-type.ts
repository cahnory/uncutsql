import { Effect, Result } from "effect";

import type {
  SemanticColumnType,
  SemanticDiagnostic,
  SemanticElement,
  SemanticFact,
  SemanticValueDomain,
} from "@uncutsql/core";

import type { PrimitiveTypeName } from "../codecs/type-name.ts";
import { formatDataType, fromDataType, toDataType } from "../model/data-type.ts";
import type { DuckdbDataType } from "../model/data-type.ts";

/** A diagnostic without its subject. The caller attaches the column subject. */
export type ColumnTypeDiagnostic = Omit<SemanticDiagnostic, "subjects">;

export interface ColumnTypeResolution {
  readonly diagnostics: readonly ColumnTypeDiagnostic[];
  readonly type: SemanticColumnType;
}

/** A primitive's domain, or the reason it has none. */
type PrimitiveMapping =
  | { readonly domain: SemanticValueDomain }
  | { readonly opaqueReason: string };

/** An opaque part of a column type: its path (ADR 0015 Decision 6) and the reason. */
interface OpaquePart {
  readonly path: string;
  readonly reason: string;
}

const known = <T>(value: T): SemanticFact<T> => ({ status: "known", value });
const unknown = { status: "unknown" } as const;

const opaque = { kind: "opaque" } as const satisfies SemanticValueDomain;

const integer = (minimum: string, maximum: string, digits: number) =>
  ({
    domain: { kind: "integer", maximum, minimum, precision: { digits, radix: 2 } },
  }) as const satisfies PrimitiveMapping;

const fixed = (domain: SemanticValueDomain): PrimitiveMapping => ({ domain });

const intervalReason = "DuckDB INTERVAL values combine months, days and microseconds";
const unionReason = "DuckDB UNION values hold one tagged member";

/**
 * The domain of each primitive type name (ADR 0015 Decision 2). `satisfies` makes a name added to
 * the type codec fail to compile until it is mapped.
 */
export const primitiveMappings = {
  bigint: integer("-9223372036854775808", "9223372036854775807", 64),
  blob: fixed({ kind: "binary" }),
  boolean: fixed({ kind: "boolean" }),
  date: fixed({ kind: "date" }),
  double: fixed({ kind: "real", precision: { digits: 53, radix: 2 } }),
  float: fixed({ kind: "real", precision: { digits: 24, radix: 2 } }),
  hugeint: integer(
    "-170141183460469231731687303715884105728",
    "170141183460469231731687303715884105727",
    128,
  ),
  integer: integer("-2147483648", "2147483647", 32),
  interval: { opaqueReason: intervalReason },
  smallint: integer("-32768", "32767", 16),
  time: fixed({ kind: "time" }),
  timestamp: fixed({ kind: "timestamp" }),
  timestamptz: fixed({ kind: "timestamp" }),
  tinyint: integer("-128", "127", 8),
  ubigint: integer("0", "18446744073709551615", 64),
  uhugeint: integer("0", "340282366920938463463374607431768211455", 128),
  uinteger: integer("0", "4294967295", 32),
  usmallint: integer("0", "65535", 16),
  utinyint: integer("0", "255", 8),
  uuid: fixed({ kind: "text" }),
  varchar: fixed({ kind: "text" }),
} as const satisfies Record<PrimitiveTypeName, PrimitiveMapping>;

/** The largest magnitude of `DECIMAL(digits, scale)`, `10^(digits−scale) − 10^−scale`, exactly. */
const decimalLimit = (digits: number, scale: number): string => {
  const whole = digits === scale ? "0" : "9".repeat(digits - scale);
  return scale === 0 ? whole : `${whole}.${"9".repeat(scale)}`;
};

const identifierPattern = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** `.name`, with the name as a JSON string when it is not an ASCII identifier. */
const fieldPath = (name: string): string =>
  `.${identifierPattern.test(name) ? name : JSON.stringify(name)}`;

/** The domain of a model value; opaque parts are appended to `opaques` in path order. */
const domainOf = (
  type: DuckdbDataType,
  path: string,
  opaques: OpaquePart[],
): SemanticValueDomain => {
  const element = (inner: DuckdbDataType, innerPath: string): SemanticElement => ({
    domain: domainOf(inner, innerPath, opaques),
    nullable: true,
  });
  switch (type.name) {
    case "decimal": {
      const limit = decimalLimit(type.precision, type.scale);
      return {
        kind: "decimal",
        maximum: limit,
        minimum: `-${limit}`,
        precision: { digits: type.precision, radix: 10, scale: type.scale },
      };
    }
    case "enum":
      return { kind: "text", values: [...type.values] };
    case "list":
      return { element: element(type.element, `${path}[]`), kind: "list" };
    case "array":
      return { element: element(type.element, `${path}[]`), kind: "list", length: type.length };
    case "struct":
      return {
        fields: type.fields.map((field) => ({
          name: field.name,
          ...element(field.type, `${path}${fieldPath(field.name)}`),
        })),
        kind: "struct",
      };
    case "map":
      return {
        key: domainOf(type.key, `${path}{key}`, opaques),
        kind: "map",
        value: element(type.value, `${path}{value}`),
      };
    case "union":
      opaques.push({ path, reason: unionReason });
      return opaque;
    default: {
      const mapping: PrimitiveMapping = primitiveMappings[type.name];
      if ("opaqueReason" in mapping) {
        opaques.push({ path, reason: mapping.opaqueReason });
        return opaque;
      }
      return mapping.domain;
    }
  }
};

/** Structural equality of JSON-compatible values, key order ignored. */
const sameValue = (left: unknown, right: unknown): boolean => {
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => sameValue(item, right[index]))
    );
  }
  if (typeof left === "object" && left !== null && typeof right === "object" && right !== null) {
    const leftKeys = Object.keys(left);
    const rightRecord = right as Readonly<Record<string, unknown>>;
    return (
      leftKeys.length === Object.keys(right).length &&
      leftKeys.every(
        (key) =>
          Object.hasOwn(right, key) &&
          sameValue((left as Readonly<Record<string, unknown>>)[key], rightRecord[key]),
      )
    );
  }
  return Object.is(left, right);
};

/** The model value of a JSON-restored `dataType` and its type text, or the reason it is refused. */
const canonicalDataType = (
  value: unknown,
): Result.Result<
  { readonly text: string; readonly type: DuckdbDataType },
  { readonly message: string }
> => {
  if (value === null) {
    return Result.fail({ message: "the column data type is missing" });
  }
  const type = fromDataType(value);
  if (Result.isFailure(type)) {
    return Result.fail(type.failure);
  }
  const model = toDataType(type.success);
  if (!sameValue(model, value)) {
    return Result.fail({
      message: `${JSON.stringify(value)} is not the canonical model value ${JSON.stringify(model)}`,
    });
  }
  const text = Effect.runSync(Effect.result(formatDataType(model)));
  return Result.isFailure(text)
    ? Result.fail(text.failure)
    : Result.succeed({ text: text.success, type: model });
};

/** `: reason` for a top-level opaque type, ` at path: reason; at path: reason` otherwise. */
const opaqueDetail = (opaques: readonly OpaquePart[]): string =>
  opaques.length === 1 && opaques[0]?.path === ""
    ? `: ${opaques[0].reason}`
    : opaques.map(({ path, reason }) => ` at ${path}: ${reason}`).join(";");

/**
 * Resolves a DuckDB column's `dataType` (the model value, possibly JSON-restored) to its semantic
 * type (ADR 0015 Decision 2). The resolver is pure, reads only `dataType` and never parses SQL.
 * Every DuckDB type is strict, so a domain is always enforced. Opaque parts and invalid values
 * produce a diagnostic for the caller to attach to the column.
 */
export const resolveColumnType = (dataType: unknown): ColumnTypeResolution => {
  const model = canonicalDataType(dataType);
  if (Result.isFailure(model)) {
    return {
      diagnostics: [
        {
          code: "duckdb.type.invalid",
          message: `Column type is invalid: ${model.failure.message}. Correct the column type declaration.`,
          severity: "error",
        },
      ],
      type: { declared: unknown, enforcement: unknown, possibleValues: unknown },
    };
  }
  const opaques: OpaquePart[] = [];
  const domain = domainOf(model.success.type, "", opaques);
  return {
    diagnostics:
      opaques.length === 0
        ? []
        : [
            {
              code: "duckdb.type.opaque",
              message: `Column type ${model.success.text} has no semantic domain${opaqueDetail(opaques)}. Configure a qualified column type override in the mapper profile.`,
              severity: "warning",
            },
          ],
    type: {
      declared: known(domain),
      enforcement: known("enforced"),
      possibleValues: known([domain]),
    },
  };
};
