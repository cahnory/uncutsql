// The type changes of ADR 0065 Decision 6: the classification of a column conversion, the
// predicates of its guards and the changes the dialect refuses. Predicates are expressions of the
// dialect that MySQL evaluates in a CHECK constraint without raising an error, and are never
// false for NULL.
import { fitsInto, schemaValueEqual, writtenValue } from "@uncutsql/core";
import type {
  Condition,
  Constraint,
  DatabaseColumn,
  TypeChange,
  TypeChangeClassification,
  TypeChangeLiteral,
  TypeChangeSupport,
  ValueDomain,
} from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { CastType } from "../codecs/expression/cast-type.ts";
import type { Expression } from "../codecs/expression/types.ts";
import {
  domainOfType,
  droppedLabels,
  failedChecks,
  floatingWidths,
  isMemberType,
  lossless,
  numberTextChecks,
  sameType,
  storedConstant,
  textChecks,
  textTypes,
  typeLabel,
  typeOf,
  unknownCharset,
  unrepresentable,
} from "../model/data-flow-domains.ts";
import type { Constant, TextChecks } from "../model/data-flow-domains.ts";
import { loweredCondition } from "../model/data-flow-values.ts";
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
  | { readonly kind: "float" }
  | { readonly kind: "double" };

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
// Text types.

const textConversion = (
  checks: TextChecks,
  from: DataType,
  to: DataType,
  value: Expression,
): { readonly convertible: Expression | undefined; readonly kept: Expression | undefined } => {
  const own = "charset" in from ? from.charset : undefined;
  const charset = "charset" in to ? to.charset : undefined;
  // The bytes the value takes in the target charset.
  const bytes = (of: Expression) => {
    if (charset === undefined || charset === own) {
      return call("LENGTH", of);
    }
    return charset === "ascii" || charset === "latin1"
      ? call("CHAR_LENGTH", of)
      : call("LENGTH", cast(of, { name: "char" }));
  };
  const fits = (of: Expression) =>
    and([
      ...(checks.characters === undefined
        ? []
        : [binary(call("CHAR_LENGTH", of), "<=", literal(`${checks.characters}`))]),
      ...(checks.bytes === undefined ? [] : [binary(bytes(of), "<=", literal(`${checks.bytes}`))]),
    ]);
  const trimmed = call("RTRIM", value);
  const fit = fits(checks.spaces === undefined ? value : trimmed);
  return {
    convertible: and([
      ...(checks.repertoire === undefined
        ? []
        : [
            {
              _tag: "NotExpression" as const,
              operand: call(
                "REGEXP_LIKE",
                cast(value, { name: "char" }),
                text(unrepresentable[checks.repertoire]!),
                text("c"),
              ),
            },
          ]),
      ...(fit ? [fit] : []),
    ]),
    kept:
      checks.spaces === "stripped"
        ? binary(call("CHAR_LENGTH", value), "=", call("CHAR_LENGTH", trimmed))
        : checks.spaces === "cut"
          ? fits(value)
          : undefined,
  };
};

// ---------------------------------------------------------------------------
// Texts read as numbers and numbers written as text.

/**
 * A text that every number type reads as a number: blanks, a sign, digits with a fraction, an
 * exponent and blanks, with no character before or after. The mantissa has at most 66 characters
 * after its leading zeros and the exponent 9 digits, which a DECIMAL holds. Possessive quantifiers
 * keep a long text within the limits of the regular expression engine.
 */
const numberSpelling =
  "^[ \t]*+[+-]?+(?=[.]?+[0-9])0*+(?![0-9.]{67})[0-9]*+(?:[.][0-9]*+)?+(?:[eE][+-]?+(?=[0-9])0*+[0-9]{0,9}+)?+[ \t]*+(?![^0]|0)";

/** A mantissa with a digit other than zero. */
const nonZeroSpelling = "^[^1-9eE]*+[1-9]";

/** The characters past which the regular expression can exceed its time limit. */
const longestSpelling = 65_535;

/** The exact number a spelled text stands for, rounded at the 30th digit of its fraction. */
const exactNumber = (value: Expression): Expression =>
  cast(value, { name: "decimal", precision: 65, scale: 30 });

/** Whether a spelled number is 1e35 or more in magnitude. */
const tooLarge = (value: Expression): Expression => {
  const mantissa = cast(call("REGEXP_REPLACE", value, text("[eE].*"), text("")), {
    name: "double",
  });
  const exponent = call(
    "COALESCE",
    cast(call("SUBSTRING", call("REGEXP_SUBSTR", value, text("[eE][+-]?[0-9]+")), literal("2")), {
      name: "signed",
    }),
    literal("0"),
  );
  // The logarithm of 1 stands in for that of a zero, which warns.
  const magnitude = binary(call("ABS", mantissa), "+", binary(mantissa, "=", literal("0")));
  return {
    _tag: "LogicalExpression",
    left: binary(mantissa, "<>", literal("0")),
    operator: "AND",
    right: binary(binary(call("LOG10", magnitude), "+", exponent), ">=", literal("35")),
  };
};

/**
 * True of a text whose whole spelling is a number in the target's range. Each test is reached only
 * once the earlier ones show that it cannot warn.
 */
const convertibleText = (from: DataType, target: NumberType, value: Expression): Expression => {
  const matches = (pattern: string) => call("REGEXP_LIKE", value, text(pattern), text("c"));
  const no: Expression = { _tag: "BooleanLiteral", value: false };
  const double = cast(value, { name: "double" });
  const range =
    target.kind === "integer"
      ? and([
          binary(exactNumber(value), ">", literal(target.min === 0n ? "-0.5" : `${target.min}.5`)),
          binary(exactNumber(value), "<", literal(`${target.max}.5`)),
        ])
      : target.kind === "decimal"
        ? convertibleNumber(
            { kind: "decimal", precision: 65, scale: 30 },
            target,
            exactNumber(value),
          )
        : undefined;
  const long = from.name === "mediumtext" || from.name === "longtext";
  return boolean({
    _tag: "CaseExpression",
    branches: [
      ...(long
        ? [
            {
              condition: binary(call("CHAR_LENGTH", value), ">", literal(`${longestSpelling}`)),
              result: no,
            },
          ]
        : []),
      { condition: { _tag: "NotExpression", operand: matches(numberSpelling) }, result: no },
      // A magnitude that a DECIMAL(65,30) does not hold. It is read from the mantissa and the
      // exponent apart, because casting a text that overflows a DOUBLE warns.
      { condition: tooLarge(value), result: no },
      // An exponent that underflows.
      {
        condition: {
          _tag: "LogicalExpression",
          left: binary(double, "=", literal("0")),
          operator: "AND",
          right: matches(nonZeroSpelling),
        },
        result: no,
      },
    ],
    else: range ?? { _tag: "BooleanLiteral", value: true },
  });
};

/** Whether a convertible text is the one the server writes for the number it stores. */
const keptText = (target: NumberType, value: Expression): Expression => {
  const stored =
    target.kind === "integer"
      ? cast(exactNumber(value), { name: "decimal", precision: 65, scale: 0 })
      : target.kind === "decimal"
        ? cast(exactNumber(value), {
            name: "decimal",
            precision: target.precision,
            scale: target.scale,
          })
        : cast(value, { name: target.kind });
  return binary(exactText(stored), "=", exactText(value));
};

/** The text MySQL writes for a finite number stored in a FLOAT or DOUBLE. */
const floatingText = (kind: "double" | "float", value: number): string => {
  const stored = kind === "float" ? Math.fround(value) : value;
  if (stored === 0) {
    return Object.is(stored, -0) ? "-0" : "0";
  }
  // A FLOAT is written with 6 significant digits, a DOUBLE with the shortest that read back.
  const magnitude = Math.abs(stored);
  const [mantissa, power] = magnitude.toExponential(kind === "float" ? 5 : undefined).split("e");
  const digits = mantissa!.replace(".", "").replace(/0+$/, "");
  const point = Number(power) + 1;
  const sign = stored < 0 ? "-" : "";
  const fixed =
    point <= 0
      ? `0.${"0".repeat(-point)}${digits}`
      : point < digits.length
        ? `${digits.slice(0, point)}.${digits.slice(point)}`
        : digits.padEnd(point, "0");
  if (
    sign.length + fixed.length <= floatingWidths[kind] &&
    point > -15 &&
    (point <= 15 || digits.length > point)
  ) {
    return `${sign}${fixed}`;
  }
  const fraction = digits.length > 1 ? `.${digits.slice(1)}` : "";
  return `${sign}${digits[0]}${fraction}e${point - 1}`;
};

/** The text of a number that a column of `type` stores unchanged. */
const numberText = (type: NumberType, value: number): string => {
  if (type.kind === "float" || type.kind === "double") {
    return floatingText(type.kind, value);
  }
  if (type.kind === "integer" || type.scale === 0) {
    return String(value);
  }
  const [whole, fraction = ""] = String(value).split(".");
  return `${whole}.${fraction.padEnd(type.scale, "0")}`;
};

/** Whether `value` is the text of a number that a column of `type` stores unchanged. */
const isNumberText = (type: NumberType, value: string): boolean => {
  if (type.kind === "float" || type.kind === "double") {
    const number = Number(value);
    return Number.isFinite(number) && floatingText(type.kind, number) === value;
  }
  if (type.kind === "integer") {
    return /^(0|-?[1-9]\d*)$/.test(value) && BigInt(value) >= type.min && BigInt(value) <= type.max;
  }
  const [, whole, fraction = ""] = /^-?(0|[1-9]\d*)(?:\.(\d+))?$/.exec(value) ?? [];
  return (
    whole !== undefined &&
    fraction.length === type.scale &&
    (whole === "0" ? 0 : whole.length) <= type.precision - type.scale &&
    !/^-[0.]*$/.test(value)
  );
};

/**
 * The text the fallback `UPDATE` of a text column writes for a number, when converting it back
 * gives exactly that number.
 */
const fallbackText = (type: NumberType, value: number): string | undefined => {
  const written = numberText(type, value);
  const read = type.kind === "float" ? Math.fround(Number(written)) : Number(written);
  // A guard passes no number of 1e35 or more.
  return read === value && Math.abs(value) < 1e35 ? written : undefined;
};

// ---------------------------------------------------------------------------
// ENUM and SET.

/** `value` as the bytes of its text, whatever the charset and collation of the column. */
const exactText = (value: Expression): Expression =>
  cast(cast(value, { name: "char" }), { name: "binary" });

/** Whether the exact text of `value` is one of `labels`, or with `negated` none of them. */
const oneOf = (value: Expression, labels: readonly string[], negated = false): Expression => ({
  _tag: "InExpression",
  expression: exactText(value),
  list: [...new Set(labels)].map(text),
  negated,
});

/**
 * Whether every member of `value` is exactly one of `labels`. Each member is wrapped in its own
 * commas and each label removed, so that nothing is left; a regular expression would exceed its
 * stack limit on a long text.
 */
const membersOf = (value: Expression, labels: readonly string[]): Expression => {
  const exact = exactText(value);
  const wrapped = call(
    "CONCAT",
    text(","),
    call("REPLACE", exact, text(","), text(",,")),
    text(","),
  );
  // The empty label last: removed earlier, it would join the members around a boundary.
  const left = [...new Set(labels)]
    .toSorted((first, second) => Number(first === "") - Number(second === ""))
    .reduce((rest, label) => call("REPLACE", rest, text(`,${label},`), text("")), wrapped);
  return {
    _tag: "LogicalExpression",
    left: binary(exact, "=", text("")),
    operator: "OR",
    right: binary(left, "=", text("")),
  };
};

/** Whether the members of `value`, all of them labels, follow their order and appear once. */
const inOrder = (value: Expression, labels: readonly string[]): Expression => {
  const exact = exactText(value);
  const ordered = [...new Set(labels)].map((label) =>
    call("IF", call("FIND_IN_SET", text(label), exact), text(label), { _tag: "NullLiteral" }),
  );
  return binary(call("CONCAT_WS", text(","), ...ordered), "=", exact);
};

/** The predicates of a conversion from or to an `ENUM` or `SET` that is not lossless. */
const memberConversion = (
  from: DataType,
  to: DataType,
  value: Expression,
): ReturnType<typeof textConversion> | "unsupported" => {
  const none = { convertible: undefined, kept: undefined };
  const textual = textTypes.has(from.name);
  if (isMemberType(to)) {
    if (!textual && !isMemberType(from)) {
      return "unsupported";
    }
    if (to.name === "enum") {
      return { ...none, convertible: oneOf(value, to.values) };
    }
    if (from.name === "enum") {
      return { ...none, convertible: oneOf(value, [...to.values, ""]) };
    }
    return {
      convertible: membersOf(value, to.values),
      kept: textual ? inOrder(value, to.values) : undefined,
    };
  }
  if (!isMemberType(from) || !textTypes.has(to.name) || unknownCharset(from, to)) {
    return "unsupported";
  }
  return from.name === "enum"
    ? { ...none, convertible: oneOf(value, droppedLabels(from, to), true) }
    : textConversion(failedChecks(to, from.values.join(",")), from, to, value);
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
  const checks = textChecks(from, to);
  const written = numberTextChecks(from, to);
  const value: Expression = { _tag: "ColumnReference", column: before.column.name };
  let convertible: Expression | undefined;
  let kept: Expression | undefined;
  if (source && target) {
    convertible = convertibleNumber(source, target, value);
    kept = keptNumber(source, target, value);
  } else if (target && textTypes.has(from.name)) {
    convertible = convertibleText(from, target, value);
    kept = keptText(target, value);
  } else if (source && written) {
    const asText = cast(value, { name: "char" });
    if (written.characters !== undefined) {
      convertible = binary(call("CHAR_LENGTH", asText), "<=", literal(`${written.characters}`));
    }
    if (written.rounds) {
      kept = binary(cast(asText, { name: source.kind as "double" | "float" }), "=", value);
    }
  } else if (typeof checks === "object") {
    ({ convertible, kept } = textConversion(checks, from, to, value));
  } else if ((isMemberType(from) || isMemberType(to)) && !lossless(from, to)) {
    const found = memberConversion(from, to, value);
    if (found === "unsupported") {
      return found;
    }
    ({ convertible, kept } = found);
  } else {
    return lossless(from, to) ? { classification: "lossless" } : "unsupported";
  }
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
  const members = [from, to].find(isMemberType);
  if (members && (numberOf(from) || numberOf(to))) {
    const through = members.name === "enum" ? "index of an ENUM" : "bitmask of a SET";
    return `${pair} is not supported, because MySQL converts through the ${through} label, not its text; ${addColumn}`;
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

// ---------------------------------------------------------------------------
// Fallback literals.

/** The expression the fallback `UPDATE` writes for a literal that `validateFallback` accepts. */
export const fallbackExpression = (
  value: TypeChangeLiteral,
  from: DataType,
  to: DataType,
): Expression => {
  if (value === null) {
    return { _tag: "NullLiteral" };
  }
  const target = numberOf(to);
  if (target && textTypes.has(from.name)) {
    return text(numberText(target, Number(value)));
  }
  return typeof value === "boolean"
    ? { _tag: "BooleanLiteral", value }
    : typeof value === "string"
      ? text(value)
      : literal(String(value));
};

/** `BETWEEN` and `IN` written as the comparisons they mean, which core evaluates. */
const comparisons = (expression: Expression): Expression => {
  switch (expression._tag) {
    case "BetweenExpression": {
      const range: Expression = {
        _tag: "LogicalExpression",
        left: binary(expression.expression, ">=", expression.low),
        operator: "AND",
        right: binary(expression.expression, "<=", expression.high),
      };
      return expression.negated ? { _tag: "NotExpression", operand: range } : range;
    }
    case "InExpression": {
      const any = expression.list
        .map((item) => binary(expression.expression, "=", item))
        .reduce((left, right) => ({ _tag: "LogicalExpression", left, operator: "OR", right }));
      return expression.negated ? { _tag: "NotExpression", operand: any } : any;
    }
    case "LogicalExpression":
      return {
        ...expression,
        left: comparisons(expression.left),
        right: comparisons(expression.right),
      };
    case "NotExpression":
      return { ...expression, operand: comparisons(expression.operand) };
    default:
      return expression;
  }
};

/**
 * The CHECK constraints of the target table as conditions on the written value (ADR 0042, "Core
 * question flow for retyped columns", point 7). A part core cannot evaluate stays unknown.
 */
const checksOf = ({ column, table }: TypeChange["after"]): readonly Condition[] => {
  const onWritten = (node: unknown): unknown => {
    if (Array.isArray(node)) {
      return node.map(onWritten);
    }
    if (!isRecord(node)) {
      return node;
    }
    return node["_tag"] === "Column" && node["column"] === column.key
      ? { _tag: "Column", ...writtenValue }
      : Object.fromEntries(Object.entries(node).map(([key, item]) => [key, onWritten(item)]));
  };
  return table.constraints.flatMap((item) =>
    item.kind === "Check"
      ? [
          onWritten(
            loweredCondition(comparisons(item.properties["expression"] as unknown as Expression), {
              reads: () => [],
              table,
            }),
          ) as Condition,
        ]
      : [],
  );
};

/** The domain of a column of `type` that stores `value` unchanged, if it does. */
const storedUnchanged = (
  type: DataType,
  value: number | boolean | string,
): ValueDomain | undefined => {
  const constant: Constant =
    typeof value === "string"
      ? { kind: "string", text: value }
      : { kind: "number", text: String(Number(value)) };
  const { domain } = storedConstant(type, constant);
  if (domain === undefined) {
    return undefined;
  }
  const stored: ValueDomain = { null: "never", values: [domain] };
  // The domain of a SET lists its members, not the sets of them that `storedConstant` proves.
  if (type.name === "set") {
    return stored;
  }
  const column = { nullable: false, values: [domainOfType(type)!] };
  return fitsInto(stored, column)._tag === "Fits" ? stored : undefined;
};

/**
 * Whether a column of the source type holds what the fallback `UPDATE` writes for a literal of the
 * target type, and converts it to that literal.
 */
const writableInSource = (
  from: DataType,
  to: DataType,
  value: number | boolean | string,
): boolean => {
  const source = numberOf(from);
  const target = numberOf(to);
  const string = (type: DataType) => textTypes.has(type.name) || isMemberType(type);
  if (target && textTypes.has(from.name)) {
    const written = fallbackText(target, Number(value));
    return written !== undefined && storedUnchanged(from, written) !== undefined;
  }
  if (source && string(to)) {
    return isNumberText(source, value as string);
  }
  return (
    (string(to) ? string(from) : source !== undefined) &&
    storedUnchanged(from, value) !== undefined &&
    // A decimal or floating value of 2^63 or more does not convert to an integer unchanged.
    !(source && source.kind !== "integer" && target?.kind === "integer" && Number(value) >= 2 ** 63)
  );
};

/**
 * Why the fallback `UPDATE`, which writes the literal in the source type before the conversion,
 * cannot leave the literal in the converted column (ADR 0065 Decision 6, Precision g).
 */
const validateFallback = (
  { after, before }: TypeChange,
  value: TypeChangeLiteral,
): string | undefined => {
  if (generation(before.column) !== undefined || generation(after.column) !== undefined) {
    return "A fallback cannot be written to a generated column.";
  }
  const from = typeOf(before.column);
  const to = typeOf(after.column);
  const nullable = (column: DatabaseColumn) =>
    !column.constraints.some((item) => item.kind === "NotNull");
  let stored: ValueDomain = { null: "always", values: [] };
  if (value === null) {
    if (!nullable(before.column) || !nullable(after.column)) {
      return "A null fallback requires a nullable column before and after the change.";
    }
  } else {
    const textual = textTypes.has(to.name) || isMemberType(to);
    const form = textual ? "string" : to.name === "boolean" ? "boolean" : "number";
    const fits =
      (numberOf(to) !== undefined || textual) && typeof value === form
        ? storedUnchanged(to, value as number | boolean | string)
        : undefined;
    if (fits === undefined) {
      return `The fallback literal does not fit the target type ${typeLabel(to)}.`;
    }
    stored = fits;
    if (!writableInSource(from, to, value as number | boolean | string)) {
      return `The fallback literal is not a value of the source type ${typeLabel(from)}, in which the UPDATE writes it before the conversion; answer accept_failure.`;
    }
  }
  const accepted = to.name === "set" ? undefined : domainOfType(to);
  return fitsInto(stored, {
    checks: checksOf(after),
    nullable: nullable(after.column),
    values: accepted ? [accepted] : "anything",
  })._tag === "NeverFits"
    ? "The fallback literal violates a CHECK constraint."
    : undefined;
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
  validateFallback,
};
