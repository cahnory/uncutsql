// The type changes of ADR 0065 Decision 6: the classification of a column conversion, the
// predicates of its guards and the changes the dialect refuses. Predicates are expressions of the
// dialect that MySQL evaluates in a CHECK constraint without raising an error, and are never
// false for NULL.
import { schemaValueEqual } from "@uncutsql/core";
import type {
  Constraint,
  DatabaseColumn,
  TypeChange,
  TypeChangeClassification,
  TypeChangeSupport,
} from "@uncutsql/core";

import type { CastType } from "../codecs/expression/cast-type.ts";
import type { Expression } from "../codecs/expression/types.ts";
import { lossless, sameType, typeLabel, typeOf } from "../model/data-flow-domains.ts";
import type { DataType } from "../model/data-type.ts";

/** A conversion that has predicates, or that needs none. */
export interface Conversion {
  readonly classification: TypeChangeClassification;
  /** True of a value the server converts; absent when it converts every value. */
  readonly convertible?: Expression;
  /** True of a convertible value that converting back recovers; absent when every one is. */
  readonly kept?: Expression;
}

type Columns = {
  readonly after: { readonly column: DatabaseColumn };
  readonly before: { readonly column: DatabaseColumn };
};

// ---------------------------------------------------------------------------
// Expressions.

const literal = (value: string): Expression =>
  value.startsWith("-")
    ? { _tag: "UnaryExpression", operand: literal(value.slice(1)), operator: "-" }
    : { _tag: "NumericLiteral", value };

const binary = (
  left: Expression,
  operator: Extract<Expression, { _tag: "BinaryExpression" }>["operator"],
  right: Expression,
): Expression => ({ _tag: "BinaryExpression", left, operator, right });

const and = (parts: readonly Expression[]): Expression | undefined =>
  parts.length
    ? parts.reduce((left, right) => ({ _tag: "LogicalExpression", left, operator: "AND", right }))
    : undefined;

const cast = (expression: Expression, type: CastType): Expression => ({
  _tag: "CastExpression",
  expression,
  type,
});

const call = (name: string, ...args: readonly Expression[]): Expression => ({
  _tag: "FunctionCall",
  arguments: args,
  name,
});

const text = (value: string): Expression => ({ _tag: "StringLiteral", value });

const when = (condition: Expression, result: Expression): Expression => ({
  _tag: "CaseExpression",
  branches: [{ condition, result }],
  else: { _tag: "BooleanLiteral", value: true },
});

/** MySQL refuses a `CASE` as a CHECK expression unless it is compared (errno 3812). */
const boolean = (expression: Expression): Expression =>
  expression._tag === "CaseExpression"
    ? { _tag: "IsExpression", expression, negated: true, test: "FALSE" }
    : expression;

// ---------------------------------------------------------------------------
// Number types.

type NumberType =
  | { readonly kind: "integer"; readonly max: bigint; readonly min: bigint }
  | { readonly kind: "decimal"; readonly precision: number; readonly scale: number }
  | { readonly kind: "float" | "double" };

const integerBits: Readonly<Record<string, bigint>> = {
  bigint: 64n,
  boolean: 8n,
  int: 32n,
  mediumint: 24n,
  smallint: 16n,
  tinyint: 8n,
};

const numberOf = (type: DataType): NumberType | undefined => {
  if (type.name === "float" || type.name === "double") {
    return { kind: type.name };
  }
  if (type.name === "decimal") {
    return { kind: "decimal", precision: type.precision, scale: type.scale };
  }
  const bits = integerBits[type.name];
  if (bits === undefined) {
    return undefined;
  }
  return "unsigned" in type && type.unsigned === true
    ? { kind: "integer", max: 2n ** bits - 1n, min: 0n }
    : { kind: "integer", max: 2n ** (bits - 1n) - 1n, min: -(2n ** (bits - 1n)) };
};

/** The largest finite FLOAT, as the double MySQL compares with. */
const floatMax = "3.4028234663852886e38";

/**
 * The bounds of a FLOAT or DOUBLE that MySQL converts to an integer type: it rounds half to even,
 * then refuses a value out of range. Near 2^63 a DOUBLE is refused from 2^63 - 1024 and at -2^63,
 * and a FLOAT of 2^63 or more would be stored as another value.
 */
const floatingToInteger = (
  source: "double" | "float",
  { max, min }: { readonly max: bigint; readonly min: bigint },
  value: Expression,
): readonly Expression[] => {
  const wide = max > 2n ** 32n;
  const lower =
    min === 0n
      ? binary(value, ">=", literal("-0.5e0"))
      : wide
        ? binary(value, source === "double" ? ">" : ">=", literal("-9223372036854775808e0"))
        : binary(value, ">=", literal(`${min}.5e0`));
  const upper = wide
    ? binary(
        value,
        "<",
        literal(source === "double" ? "9223372036854774784e0" : "9223372036854775807e0"),
      )
    : binary(value, "<", literal(`${max}.5e0`));
  return [lower, upper];
};

/** The decimal digits and power of ten of a non-negative number as JavaScript writes it. */
const decimalParts = (value: number): readonly [bigint, number] => {
  const [, whole, fraction = "", exponent = "0"] = /^(\d+)(?:\.(\d+))?(?:e\+?(-?\d+))?$/.exec(
    String(value),
  )!;
  return [BigInt(`${whole}${fraction}`), Number(exponent) - fraction.length];
};

const neighbour = (value: number, step: bigint): number => {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  view.setBigUint64(0, view.getBigUint64(0) + step);
  return view.getFloat64(0);
};

/**
 * The smallest double that MySQL does not store in `DECIMAL(precision, scale)`: it rounds the
 * shortest decimal spelling of a double half away from zero.
 */
const decimalLimit = (precision: number, scale: number): string => {
  // The first value that rounds out of range is (10^(precision+1) - 5) / 10^(scale+1).
  const bound = 10n ** BigInt(precision + 1) - 5n;
  const reaches = (value: number) => {
    const [digits, exponent] = decimalParts(value);
    const shift = exponent + scale + 1;
    return shift >= 0
      ? digits * 10n ** BigInt(shift) >= bound
      : digits >= bound * 10n ** BigInt(-shift);
  };
  let limit = Number(`${bound}e${-(scale + 1)}`);
  while (!reaches(limit)) {
    limit = neighbour(limit, 1n);
  }
  while (reaches(neighbour(limit, -1n))) {
    limit = neighbour(limit, -1n);
  }
  return limit.toExponential().replace("e+", "e");
};

const convertibleNumber = (
  source: NumberType,
  target: NumberType,
  value: Expression,
): Expression | undefined => {
  const between = (
    low: string,
    lowOperator: ">" | ">=",
    high: string,
    highOperator: "<" | "<=",
  ) => [binary(value, lowOperator, literal(low)), binary(value, highOperator, literal(high))];
  if (target.kind === "integer") {
    if (source.kind === "integer") {
      return and([
        ...(source.min < target.min ? [binary(value, ">=", literal(`${target.min}`))] : []),
        ...(source.max > target.max ? [binary(value, "<=", literal(`${target.max}`))] : []),
      ]);
    }
    if (source.kind === "decimal") {
      // MySQL rounds half away from zero, then refuses a value out of range.
      const { precision, scale } = source;
      const rounded = 10n ** BigInt(precision - scale) - (scale === 0 ? 1n : 0n);
      // A DECIMAL is converted to BIGINT UNSIGNED through the signed range.
      const max = target.max > 2n ** 63n ? 2n ** 63n - 1n : target.max;
      return and([
        ...(-rounded < target.min
          ? [binary(value, ">", literal(target.min === 0n ? "-0.5" : `${target.min}.5`))]
          : []),
        ...(rounded > max ? [binary(value, "<", literal(`${max}.5`))] : []),
      ]);
    }
    return and(floatingToInteger(source.kind, target, value));
  }
  if (target.kind === "decimal") {
    const { precision, scale } = target;
    const digits = precision - scale;
    const limit = 10n ** BigInt(digits);
    if (source.kind === "integer") {
      return and([
        ...(-source.min >= limit ? [binary(value, ">", literal(`-${limit}`))] : []),
        ...(source.max >= limit ? [binary(value, "<", literal(`${limit}`))] : []),
      ]);
    }
    if (source.kind === "decimal") {
      const sourceDigits = source.precision - source.scale;
      const rounds = source.scale > scale;
      if (sourceDigits < digits || (sourceDigits === digits && !rounds)) {
        return undefined;
      }
      const bound = rounds ? `${"9".repeat(digits) || "0"}.${"9".repeat(scale)}5` : `${limit}`;
      return and(between(`-${bound}`, ">", bound, "<"));
    }
    // Every FLOAT is below 10^39.
    if (source.kind === "float" && digits > 38) {
      return undefined;
    }
    const bound = decimalLimit(precision, scale);
    return and(between(`-${bound}`, ">", bound, "<"));
  }
  if (target.kind === "float") {
    if (source.kind === "double") {
      return and(between(`-${floatMax}`, ">=", floatMax, "<="));
    }
    if (source.kind === "decimal" && source.precision - source.scale > 38) {
      return binary(call("ABS", cast(value, { name: "double" })), "<=", literal(floatMax));
    }
  }
  return undefined;
};

/**
 * Whether an integer is a FLOAT or DOUBLE: its magnitude is below the power of two that its lowest
 * set bit and the `bits` of the mantissa reach.
 */
const exactInteger = (value: Expression, bits: number): Expression => {
  const binaryText = call("BIN", value);
  const trailingZeros = binary(
    call("CHAR_LENGTH", binaryText),
    "-",
    call("CHAR_LENGTH", call("REGEXP_REPLACE", binaryText, text("0+$"), text(""))),
  );
  return binary(
    call("ABS", cast(value, { name: "decimal", precision: 20, scale: 0 })),
    "<",
    call("POW", literal("2"), binary(literal(`${bits}`), "+", trailingZeros)),
  );
};

const notNegativeZero = (value: Expression): Expression =>
  binary(cast(value, { name: "char" }), "<>", text("-0"));

const keptNumber = (
  source: NumberType,
  target: NumberType,
  value: Expression,
): Expression | undefined => {
  if (source.kind === "integer") {
    if (target.kind !== "float" && target.kind !== "double") {
      return undefined;
    }
    const bits = target.kind === "float" ? 24 : 53;
    const magnitude = source.max > -source.min ? source.max : -source.min;
    return magnitude > 2n ** BigInt(bits) ? exactInteger(value, bits) : undefined;
  }
  if (source.kind === "decimal") {
    const { precision, scale } = source;
    if (target.kind === "integer") {
      return scale > 0 ? binary(call("ROUND", value, literal("0")), "=", value) : undefined;
    }
    if (target.kind === "decimal") {
      return target.scale < scale
        ? binary(call("ROUND", value, literal(`${target.scale}`)), "=", value)
        : undefined;
    }
    // A DOUBLE recovers every decimal of 15 digits, a FLOAT of 6.
    if (precision <= (target.kind === "double" ? 15 : 6)) {
      return undefined;
    }
    const stored = cast(value, { name: target.kind });
    // Converting back can round up to the first value out of range. NULL takes the ELSE branch.
    return {
      _tag: "CaseExpression",
      branches: [
        {
          condition: binary(
            call("ABS", cast(value, { name: "double" })),
            ">=",
            literal(`1e${precision - scale}`),
          ),
          result: { _tag: "BooleanLiteral", value: false },
        },
      ],
      else: binary(cast(stored, { name: "decimal", precision, scale }), "=", value),
    };
  }
  if (target.kind === "integer") {
    return and([binary(value, "=", call("ROUND", value)), notNegativeZero(value)]);
  }
  if (target.kind === "decimal") {
    const stored = cast(value, {
      name: "decimal",
      precision: target.precision,
      scale: target.scale,
    });
    return and([binary(cast(stored, { name: source.kind }), "=", value), notNegativeZero(value)]);
  }
  return source.kind === "double" && target.kind === "float"
    ? binary(cast(cast(value, { name: "float" }), { name: "double" }), "=", value)
    : undefined;
};

// ---------------------------------------------------------------------------
// Conversions.

const generation = (column: DatabaseColumn) =>
  column.constraints.find((item) => item.kind === "Generated");

/**
 * How MySQL converts the stored values when a column takes the type of `after`: `undefined` when
 * nothing converts (an equal type, or a generated destination, which the server recomputes), and
 * `"unsupported"` for a pair without predicates.
 */
export const typeConversion = ({
  after,
  before,
}: Columns): Conversion | "unsupported" | undefined => {
  if (
    schemaValueEqual(before.column.dataType, after.column.dataType) ||
    generation(after.column) !== undefined
  ) {
    return undefined;
  }
  const from = typeOf(before.column);
  const to = typeOf(after.column);
  // A collation alone, and BOOLEAN as TINYINT, convert no value.
  if (sameType(from, to)) {
    return { classification: "lossless" };
  }
  const source = numberOf(from);
  const target = numberOf(to);
  if (!source || !target) {
    return lossless(from, to) ? { classification: "lossless" } : "unsupported";
  }
  const value: Expression = { _tag: "ColumnReference", column: before.column.name };
  const convertible = convertibleNumber(source, target, value);
  const kept = keptNumber(source, target, value);
  return {
    classification: kept
      ? convertible
        ? "both"
        : "may_lose"
      : convertible
        ? "may_fail"
        : "lossless",
    ...(convertible ? { convertible } : {}),
    ...(kept ? { kept } : {}),
  };
};

/** The CHECK expressions that guard a conversion, the failure guard first. */
export const guardPredicates = (
  { convertible, kept }: Conversion,
  answered: { readonly failure: boolean; readonly loss: boolean },
): readonly Expression[] => [
  ...(convertible && answered.failure ? [convertible] : []),
  ...(kept && answered.loss ? [boolean(convertible ? when(convertible, kept) : kept)] : []),
];

/** Whether the conversion depends on the session `time_zone` or on the current date. */
const readsSession = (from: DataType, to: DataType): boolean =>
  (from.name !== to.name && (from.name === "timestamp" || to.name === "timestamp")) ||
  (from.name === "time" && (to.name === "date" || to.name === "datetime"));

const refusingActions: Readonly<Record<string, readonly string[]>> = {
  onDelete: ["SET NULL", "SET DEFAULT"],
  onUpdate: ["CASCADE", "SET NULL", "SET DEFAULT"],
};

/** Why MySQL accepts no CHECK constraint on the column, or `undefined`. */
const guardRestriction = (
  column: DatabaseColumn,
  constraints: readonly Constraint[],
): string | undefined => {
  if (column.constraints.some((item) => item.kind === "AutoIncrement")) {
    return "an AUTO_INCREMENT column (error 3818)";
  }
  for (const item of constraints) {
    const columns = item.properties["columns"];
    if (item.kind !== "ForeignKey" || !Array.isArray(columns) || !columns.includes(column.key)) {
      continue;
    }
    for (const [property, actions] of Object.entries(refusingActions)) {
      const action = item.properties[property];
      if (typeof action === "string" && actions.includes(action)) {
        const event = property === "onDelete" ? "ON DELETE" : "ON UPDATE";
        return `a foreign-key column with ${event} ${action} (error 3823)`;
      }
    }
  }
  return undefined;
};

const addColumn =
  "add a column of the new type, fill it with an authored UPDATE in a draft, then drop the old one";

/** Why the dialect refuses the change, naming both types and the remedy, or `undefined`. */
export const typeChangeRefusal = (change: TypeChange): string | undefined => {
  const conversion = typeConversion(change);
  if (conversion === undefined) {
    return undefined;
  }
  const from = typeOf(change.before.column);
  const to = typeOf(change.after.column);
  const pair = `changing ${typeLabel(from)} to ${typeLabel(to)}`;
  if (readsSession(from, to)) {
    return `${pair} is not supported, because the result depends on the session time_zone or the current date; ${addColumn}, converting with CONVERT_TZ`;
  }
  if (conversion === "unsupported") {
    return `${pair} is not supported yet; ${addColumn}`;
  }
  if (conversion.classification === "lossless") {
    return undefined;
  }
  const restriction = guardRestriction(change.before.column, change.before.table.constraints);
  return restriction === undefined
    ? undefined
    : `${pair} is not supported, because MySQL accepts no CHECK constraint on ${restriction}, so no guard can protect the conversion; ${addColumn}`;
};

export const typeChange: TypeChangeSupport = {
  classify: (change) => {
    const conversion = typeConversion(change);
    return typeof conversion === "object" && typeChangeRefusal(change) === undefined
      ? conversion.classification
      : undefined;
  },
  // MODIFY converts without a cast.
  conversionKind: () => "implicit",
  displayTypes: ({ after, before }) => ({
    source: typeLabel(typeOf(before.column)),
    target: typeLabel(typeOf(after.column)),
  }),
  validateFallback: () =>
    "a fallback value is not supported yet; answer the failure question another way",
};
