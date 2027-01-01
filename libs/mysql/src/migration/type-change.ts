import { Result } from "effect";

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
  blobBytes,
  charWidths,
  domainOfType,
  droppedLabels,
  failedChecks,
  floatingWidths,
  isMemberType,
  lossless,
  sameType,
  storedConstant,
  textBytes,
  textChecks,
  textTypes,
  typeLabel,
  typeOf,
  unknownCharset,
  unrepresentable,
  writtenTextChecks,
} from "../model/data-flow-domains.ts";
import type { Constant, MemberType, TextChecks } from "../model/data-flow-domains.ts";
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

type Predicates = Pick<Conversion, "convertible" | "kept">;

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
): Predicates => {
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
  const convertible = and([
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
  ]);
  const kept =
    checks.spaces === "stripped"
      ? binary(call("CHAR_LENGTH", value), "=", call("CHAR_LENGTH", trimmed))
      : checks.spaces === "cut"
        ? fits(value)
        : undefined;
  return { ...(convertible ? { convertible } : {}), ...(kept ? { kept } : {}) };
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
const memberConversion = (from: DataType, to: DataType, value: Expression): Predicates => {
  if (isMemberType(to)) {
    if (to.name === "enum") {
      return { convertible: oneOf(value, to.values) };
    }
    if (from.name === "enum") {
      return { convertible: oneOf(value, [...to.values, ""]) };
    }
    return {
      convertible: membersOf(value, to.values),
      ...(textTypes.has(from.name) ? { kept: inOrder(value, to.values) } : {}),
    };
  }
  // The pair refusals leave a source with labels.
  const source = from as MemberType;
  return source.name === "enum"
    ? { convertible: oneOf(value, droppedLabels(source, to), true) }
    : textConversion(failedChecks(to, source.values.join(",")), source, to, value);
};

// ---------------------------------------------------------------------------
// Dates, times and years.

const temporalNames: ReadonlySet<string> = new Set(["date", "time", "datetime", "timestamp"]);

const fspOf = (type: DataType): number => ("fsp" in type ? type.fsp : 0);

const or = (parts: readonly Expression[]): Expression =>
  parts.reduce((left, right) => ({ _tag: "LogicalExpression", left, operator: "OR", right }));

const isNull = (value: Expression): Expression => ({
  _tag: "IsExpression",
  expression: value,
  negated: false,
  test: "NULL",
});

/** The CAST type that holds the values of a date or time type. */
const temporalCast = (type: DataType): CastType =>
  type.name === "date"
    ? { name: "date" }
    : { fsp: fspOf(type), name: type.name === "time" ? "time" : "datetime" };

/** The first DATETIME that rounds to `fsp` digits past the end of the range. */
const lastDateTime = (fsp: number): string => `9999-12-31 23:59:59.${"9".repeat(fsp)}5`;

/**
 * A conversion between dates and times that reads neither the session nor the current date. A
 * value that rounds past the end of the DATETIME range fails; the end of the TIMESTAMP range has
 * no predicate, as a CHECK constraint cannot read it apart from the session time_zone.
 */
const temporalConversion = (from: DataType, to: DataType, value: Expression): Predicates => {
  // A TIME keeps no date.
  if (to.name === "time" && from.name !== "time") {
    return { kept: isNull(value) };
  }
  if (to.name === "date") {
    return {
      ...(fspOf(from) > 0 ? { convertible: binary(value, "<", text(lastDateTime(0))) } : {}),
      kept: binary(cast(value, { name: "date" }), "=", value),
    };
  }
  if (from.name === "date" || fspOf(to) >= fspOf(from)) {
    return {};
  }
  return {
    ...(to.name === "datetime"
      ? { convertible: binary(value, "<", text(lastDateTime(fspOf(to)))) }
      : {}),
    kept: binary(cast(value, temporalCast(to)), "=", value),
  };
};

/** The end of a text: `$` also matches before a last line break. */
const textEnd = "(?![^0]|0)";

/** A day of the calendar from year 1, its month and day with one or two digits. */
const day =
  "(?!0000)(?:[0-9]{4}-(?:(?:0?[13578]|1[02])-(?:0?[1-9]|[12][0-9]|3[01])" +
  "|(?:0?[469]|11)-(?:0?[1-9]|[12][0-9]|30)|0?2-(?:0?[1-9]|1[0-9]|2[0-8]))" +
  "|(?:[0-9]{2}(?:0[48]|[2468][048]|[13579][26])|(?:[02468][048]|[13579][26])00)-0?2-29)";

const minutes = ":[0-5]?[0-9]:[0-5]?[0-9](?:[.][0-9]{1,6})?";

/**
 * The whole spellings of a text that convert to a date, time or year type: the server takes more,
 * which count as failing.
 */
const temporalSpelling = (type: DataType): string => {
  if (type.name === "year") {
    return `^(?:0000|190[1-9]|19[1-9][0-9]|20[0-9]{2}|21[0-4][0-9]|215[0-5]|[0-9]{1,2})${textEnd}`;
  }
  // Spaces around a date or time spell the same value.
  const spaced = (value: string) => `^ *+${value} *+${textEnd}`;
  if (type.name === "date") {
    return spaced(day);
  }
  if (type.name === "time") {
    const hours = "(?:[0-9]{1,2}|[1-7][0-9]{2}|8[0-2][0-9]|83[0-8])";
    // A negative zero is stored without its sign, which CAST keeps.
    return spaced(`(?!-[0:.]*+ *+${textEnd})-?(?!838:59:59[.]0*[1-9])${hours}${minutes}`);
  }
  const fsp = fspOf(type);
  const beyond = fsp < 6 ? `(?!9999-12-31[ T]23:59:59[.]${"9".repeat(fsp)}[5-9])` : "";
  return spaced(`${beyond}${day}(?:[ T](?:[01]?[0-9]|2[0-3])${minutes})?`);
};

/**
 * A text converts to a date, time or year when its whole spelling is one of its values; another
 * spelling than the one the server writes is a loss, as is a two-digit year, which it rewrites.
 */
const spelledConversion = (to: DataType, value: Expression): Predicates => ({
  convertible: call("REGEXP_LIKE", value, text(temporalSpelling(to)), text("c")),
  kept:
    to.name === "year"
      ? binary(call("CHAR_LENGTH", value), "=", literal("4"))
      : binary(exactText(cast(value, temporalCast(to))), "=", exactText(value)),
});

/** The numbers a YEAR column holds. */
const yearNumbers: NumberType = { kind: "integer", max: 2155n, min: 0n };

/**
 * A number converts to a YEAR when it rounds to 0, to a two-digit year, which the server rewrites,
 * or to a year from 1901 to 2155.
 */
const yearConversion = (source: NumberType, value: Expression): Predicates => {
  const zeroOrLate = or([binary(value, "=", literal("0")), binary(value, ">=", literal("1901"))]);
  if (source.kind === "integer") {
    const short = and([
      ...(source.min < 0n ? [binary(value, ">=", literal("0"))] : []),
      ...(source.max > 99n ? [binary(value, "<=", literal("99"))] : []),
    ])!;
    const late = and([
      binary(value, ">=", literal("1901")),
      ...(source.max > 2155n ? [binary(value, "<=", literal("2155"))] : []),
    ])!;
    return { convertible: source.max >= 1901n ? or([short, late]) : short, kept: zeroOrLate };
  }
  // DECIMAL rounds half away from zero, FLOAT and DOUBLE half to even.
  const exact = source.kind === "decimal";
  const bound = (number: string) => literal(exact ? number : `${number}e0`);
  const short = and([
    binary(value, exact ? ">" : ">=", bound("-0.5")),
    binary(value, "<", bound("99.5")),
  ])!;
  const late = and([
    binary(value, exact ? ">=" : ">", bound("1900.5")),
    binary(value, "<", bound("2155.5")),
  ])!;
  return {
    convertible: or([short, late]),
    kept: and([
      binary(value, "=", call("ROUND", value)),
      zeroOrLate,
      ...(exact ? [] : [notNegativeZero(value)]),
    ])!,
  };
};

// ---------------------------------------------------------------------------
// Binary types and JSON.

const binaryNames: ReadonlySet<string> = new Set([
  "binary",
  "varbinary",
  "tinyblob",
  "blob",
  "mediumblob",
  "longblob",
]);

/** The most bytes a value of a binary or text column takes. */
const byteLimit = (type: DataType): number => {
  if ("length" in type) {
    const charset = "charset" in type ? type.charset : undefined;
    return type.length * (binaryNames.has(type.name) ? 1 : (charWidths[charset ?? ""] ?? 4));
  }
  // A LONGTEXT holds as many bytes as a LONGBLOB.
  return blobBytes[type.name] ?? textBytes[type.name] ?? blobBytes["longblob"]!;
};

/** A text keeps the bytes of its charset; BINARY pads a shorter value with zero bytes. */
const toBinary = (from: DataType, to: DataType, value: Expression): Predicates => {
  const limit = byteLimit(to);
  const length = call("LENGTH", value);
  return {
    ...(byteLimit(from) > limit ? { convertible: binary(length, "<=", literal(`${limit}`)) } : {}),
    ...(to.name === "binary" ? { kept: binary(length, "=", literal(`${limit}`)) } : {}),
  };
};

/** Bytes read as latin1, every one a character; trailing spaces that do not fit are cut. */
const binaryToText = (from: DataType, to: DataType, value: Expression): Predicates => {
  const most = byteLimit(from);
  const bytes = textBytes[to.name];
  return textConversion(
    {
      ...("length" in to && most > to.length ? { characters: to.length } : {}),
      ...(bytes !== undefined && most > bytes ? { bytes } : {}),
      spaces: to.name === "char" ? "stripped" : "cut",
    },
    from,
    to,
    value,
  );
};

/** A text is read as a document; a document is written as the text CAST writes. */
const jsonConversion = (from: DataType, to: DataType, value: Expression): Predicates => {
  if (to.name === "json") {
    return {
      convertible: call("JSON_VALID", value),
      kept: binary(exactText(cast(value, { name: "json" })), "=", exactText(value)),
    };
  }
  const bytes = textBytes[to.name];
  const charset = "charset" in to ? to.charset : undefined;
  return textConversion(
    {
      ...("length" in to ? { characters: to.length } : {}),
      ...(bytes === undefined ? {} : { bytes }),
      ...(charset !== undefined && Object.hasOwn(unrepresentable, charset)
        ? { repertoire: charset }
        : {}),
    },
    from,
    to,
    cast(value, { name: "char" }),
  );
};

// ---------------------------------------------------------------------------
// Conversions.

/** What a conversion reads besides its values, or `undefined`. */
const sessionReads = (from: DataType, to: DataType): string | undefined => {
  const zoned = from.name !== to.name && (from.name === "timestamp" || to.name === "timestamp");
  const dated = from.name === "time" && ["date", "datetime", "timestamp"].includes(to.name);
  const reads = [
    ...(zoned ? ["the session time_zone"] : []),
    ...(dated ? ["the current date"] : []),
  ];
  return reads.length ? reads.join(" and ") : undefined;
};

type Family = "binary" | "json" | "member" | "number" | "temporal" | "text" | "year";

const familyOf = (type: DataType): Family => {
  if (numberOf(type)) {
    return "number";
  }
  if (isMemberType(type)) {
    return "member";
  }
  if (textTypes.has(type.name)) {
    return "text";
  }
  if (temporalNames.has(type.name)) {
    return "temporal";
  }
  return type.name === "json" || type.name === "year" ? type.name : "binary";
};

/** Why no predicate tells how MySQL converts the pair, or `undefined`. */
const pairRefusal = (from: DataType, to: DataType): string | undefined => {
  const source = familyOf(from);
  const target = familyOf(to);
  const either = (family: Family) => source === family || target === family;
  const only = (...families: readonly Family[]) =>
    families.includes(source) && families.includes(target);
  const members = [from, to].find(isMemberType);
  if (members && either("number")) {
    const through = members.name === "enum" ? "index of an ENUM" : "bitmask of a SET";
    return `MySQL converts through the ${through} label, not its text`;
  }
  if (members && !only("member", "text")) {
    return "only a text converts to and from the labels of an ENUM or SET";
  }
  if (either("json") && !only("json", "text")) {
    return "only a text converts to and from JSON";
  }
  if (either("binary") && !only("binary", "text")) {
    return "only a text or a binary type converts to and from a binary type";
  }
  if (either("temporal") && (either("number") || either("year"))) {
    return "MySQL reads one through the digits of the other, not as the same value";
  }
  const charset = "charset" in to ? to.charset : undefined;
  if (source === "binary" && target === "text" && charset !== "latin1") {
    const named = charset ?? "an undeclared charset";
    return `no predicate reliably tells whether bytes are valid in ${named}; only latin1 holds every byte`;
  }
  // Labels between ENUM and SET types are compared, not converted between charsets.
  return target !== "member" && source !== "binary" && unknownCharset(from, to)
    ? `the characters of charset ${charset} are not known`
    : undefined;
};

/** The predicates of a pair that neither reads the session nor is refused. */
const predicatesOf = (from: DataType, to: DataType, value: Expression): Predicates => {
  const source = familyOf(from);
  const target = familyOf(to);
  if (source === "binary" || target === "binary") {
    return target === "binary" ? toBinary(from, to, value) : binaryToText(from, to, value);
  }
  if (source === "json" || target === "json") {
    return jsonConversion(from, to, value);
  }
  if (source === "member" || target === "member") {
    return lossless(from, to) ? {} : memberConversion(from, to, value);
  }
  if (source === "temporal" && target === "temporal") {
    return temporalConversion(from, to, value);
  }
  if (source === "text" && target === "text") {
    // The pair refusals leave the charsets whose characters are known.
    return textConversion(textChecks(from, to) as TextChecks, from, to, value);
  }
  const number = source === "year" ? yearNumbers : numberOf(from);
  if (target === "text") {
    const { characters, rounds } = writtenTextChecks(from, to)!;
    const asText = cast(value, { name: "char" });
    return {
      ...(characters === undefined
        ? {}
        : { convertible: binary(call("CHAR_LENGTH", asText), "<=", literal(`${characters}`)) }),
      ...(rounds
        ? { kept: binary(cast(asText, { name: number!.kind as "double" | "float" }), "=", value) }
        : {}),
    };
  }
  const found = numberOf(to);
  if (source === "text") {
    return found
      ? { convertible: convertibleText(from, found, value), kept: keptText(found, value) }
      : spelledConversion(to, value);
  }
  if (target === "year") {
    return yearConversion(number!, value);
  }
  const convertible = convertibleNumber(number!, found!, value);
  const kept = keptNumber(number!, found!, value);
  return { ...(convertible ? { convertible } : {}), ...(kept ? { kept } : {}) };
};

const generation = (column: DatabaseColumn) =>
  column.constraints.find((item) => item.kind === "Generated");

/**
 * How MySQL converts the stored values when a column takes the type of `after`: `undefined` when
 * nothing converts (an equal type, or a generated destination, which the server recomputes), and
 * `"unsupported"` for a pair that the dialect refuses on every column.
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
  if (sessionReads(from, to) !== undefined || pairRefusal(from, to) !== undefined) {
    return "unsupported";
  }
  const { convertible, kept } = predicatesOf(from, to, {
    _tag: "ColumnReference",
    column: before.column.name,
  });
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
  if (conversion === "unsupported") {
    const reads = sessionReads(from, to);
    if (reads === undefined) {
      return `${pair} is not supported, because ${pairRefusal(from, to)}; ${addColumn}`;
    }
    const zone = reads.includes("time_zone") ? ", converting with CONVERT_TZ" : "";
    return `${pair} is not supported, because the result reads ${reads}; ${addColumn}${zone}`;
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

/**
 * The generated fill of a column that takes the expand/fill/contract layout (ADR 0065 Decision 8,
 * Precision k): `column`, the old one, where it converts, else `otherwise`, and `NULL` kept.
 */
export const fallbackFill = (
  column: string,
  convertible: Expression,
  otherwise: Expression,
): Expression => {
  const old: Expression = { _tag: "ColumnReference", column };
  return {
    _tag: "CaseExpression",
    branches: [
      { condition: isNull(old), result: { _tag: "NullLiteral" } },
      { condition: convertible, result: old },
    ],
    else: otherwise,
  };
};

/** The expression a fallback writes for a literal that `validateFallback` accepts. */
export const fallbackExpression = (
  value: TypeChangeLiteral,
  from: DataType,
  to: DataType,
): Expression => {
  if (value === null) {
    return { _tag: "NullLiteral" };
  }
  const target = numberOf(to);
  if (textTypes.has(from.name) && (target || to.name === "year")) {
    // A text that only the layout writes may not be the one the server writes for the number.
    return text(writtenText(to, value as number | boolean | string) ?? String(value));
  }
  return typeof value === "boolean"
    ? { _tag: "BooleanLiteral", value }
    : typeof value === "string"
      ? text(value)
      : literal(String(value));
};

/** The text that a text column holds for a year: `'0'` would be read as 2000. */
const yearText = (value: number): string => (value === 0 ? "0000" : String(value));

/** Whether `value` is how MySQL writes a value of a date, time or year type. */
const isTemporalText = (type: DataType, value: string): boolean => {
  const fraction = fspOf(type) === 0 ? "" : `[.][0-9]{${fspOf(type)}}`;
  const date = "[0-9]{4}-[0-9]{2}-[0-9]{2}";
  const patterns: Readonly<Record<string, string>> = {
    date,
    datetime: `${date} [0-9]{2}:[0-9]{2}:[0-9]{2}${fraction}`,
    time: `(?!-00:00:00(?:[.]0+)?$)-?(?:[0-9]{2}|[1-8][0-9]{2}):[0-9]{2}:[0-9]{2}${fraction}`,
    year: "0000|19(?:0[1-9]|[1-9][0-9])|20[0-9]{2}|21(?:[0-4][0-9]|5[0-5])",
  };
  const pattern = patterns[type.name === "timestamp" ? "datetime" : type.name]!;
  return new RegExp(`^(?:${pattern})$`).test(value);
};

/**
 * A JSON document as MySQL writes it: object keys ordered by their length in bytes, then by their
 * bytes. `undefined` for a value whose spelling is not proven: a number that JavaScript does not
 * write as MySQL does, a rarely escaped control character or more than 100 levels.
 */
const jsonText = (node: unknown, depth: number): string | undefined => {
  if (node === null || typeof node === "boolean") {
    return String(node);
  }
  if (typeof node === "number") {
    const proven = Number.isSafeInteger(node)
      ? !Object.is(node, -0)
      : Number.isFinite(node) && !Number.isInteger(node) && !String(node).includes("e");
    return proven ? String(node) : undefined;
  }
  if (typeof node === "string") {
    const rare = [...node].some((item) => item < " " && !"\b\t\n\f\r".includes(item));
    return rare ? undefined : JSON.stringify(node);
  }
  if (depth >= 100) {
    return undefined;
  }
  const bytes = (key: string) => Buffer.from(key);
  const items = Array.isArray(node)
    ? node.map((item) => jsonText(item, depth + 1))
    : Object.entries(node as object)
        .toSorted(
          ([left], [right]) =>
            bytes(left).length - bytes(right).length || Buffer.compare(bytes(left), bytes(right)),
        )
        .map(([key, item]) => {
          const written = jsonText(item, depth + 1);
          return written === undefined ? undefined : `${JSON.stringify(key)}: ${written}`;
        });
  if (items.includes(undefined)) {
    return undefined;
  }
  return Array.isArray(node) ? `[${items.join(", ")}]` : `{${items.join(", ")}}`;
};

const isJsonText = (value: string): boolean =>
  Result.getOrElse(
    Result.map(
      Result.try(() => JSON.parse(value) as unknown),
      (parsed) => jsonText(parsed, 0) === value,
    ),
    () => false,
  );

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
 * The CHECK constraints of the table on either side of the change, as conditions on the written
 * value (ADR 0042, "Core question flow for retyped columns", point 7). A part core cannot evaluate
 * stays unknown.
 */
const checksOf = ({ column, table }: TypeChange["after" | "before"]): readonly Condition[] => {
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
  if (type.name === "json") {
    return typeof value === "string" && isJsonText(value)
      ? { null: "never", values: [domainOfType(type)!] }
      : undefined;
  }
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
 * The text a text column of the source holds for a number or year literal of the target, when the
 * fallback `UPDATE` writes it and converting it back gives the literal.
 */
const writtenText = (to: DataType, value: number | boolean | string): string | undefined => {
  const target = numberOf(to);
  return target ? fallbackText(target, Number(value)) : yearText(Number(value));
};

/**
 * The values a column of `type` accepts, for `fitsInto`: `anything` for a SET or for a type whose
 * domain is not modelled.
 */
const acceptedValues = (type: DataType): ValueDomain["values"] => {
  const domain = type.name === "set" ? undefined : domainOfType(type);
  return domain ? [domain] : "anything";
};

/**
 * Whether the bytes of `value` may differ between its text and binary spellings: only those of ASCII
 * are those of the literal, whatever the charset of the text column.
 */
const altersBytes = (from: DataType, to: DataType, value: number | boolean | string): boolean =>
  binaryNames.has(from.name) !== binaryNames.has(to.name) &&
  new TextEncoder().encode(value as string).length !== (value as string).length;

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
  if (textTypes.has(from.name) && (target || to.name === "year")) {
    const written = writtenText(to, value);
    return written !== undefined && storedUnchanged(from, written) !== undefined;
  }
  if (textTypes.has(to.name) || isMemberType(to)) {
    if (source) {
      return isNumberText(source, value as string);
    }
    if (
      (from.name === "year" || temporalNames.has(from.name)) &&
      !isTemporalText(from, value as string)
    ) {
      return false;
    }
  }
  return (
    !altersBytes(from, to, value) &&
    storedUnchanged(from, value) !== undefined &&
    // A decimal or floating value of 2^63 or more does not convert to an integer unchanged.
    !(source && source.kind !== "integer" && target?.kind === "integer" && Number(value) >= 2 ** 63)
  );
};

const nullable = (column: DatabaseColumn) =>
  !column.constraints.some((item) => item.kind === "NotNull");

/**
 * The domain of the value that the fallback `UPDATE` writes into the source column: the literal, or
 * for a text source the text written for it. `undefined` when that value is not proven.
 */
const writtenInSource = (
  from: DataType,
  to: DataType,
  value: TypeChangeLiteral,
): ValueDomain | undefined => {
  if (value === null) {
    return { null: "always", values: [] };
  }
  const target = numberOf(to);
  if (textTypes.has(from.name) && (target || to.name === "year")) {
    const written = writtenText(to, value as number | boolean | string);
    return written === undefined ? undefined : storedUnchanged(from, written);
  }
  return storedUnchanged(from, value as number | boolean | string);
};

/**
 * Whether no value of `written` passes the CHECK constraints or NOT NULL of `side`, a column of
 * `type`.
 */
const neverFitsSide = (
  written: ValueDomain,
  side: TypeChange["after" | "before"],
  type: DataType,
): boolean =>
  fitsInto(written, {
    checks: checksOf(side),
    nullable: nullable(side.column),
    values: acceptedValues(type),
  })._tag === "NeverFits";

/**
 * Whether the server stores a converted fill as the strict `MODIFY` does (ADR 0065 Decision 8,
 * Precision k). It does not where a fraction rounds to zero from below into an unsigned type, which
 * the assignment refuses (errno 1264), nor for bytes that the fill would write in another charset.
 */
const fillsAlike = (from: DataType, to: DataType, value: number | boolean | string): boolean => {
  const source = numberOf(from);
  const target = to.name === "year" ? yearNumbers : numberOf(to);
  return !(
    altersBytes(from, to, value) ||
    (source?.kind === "decimal" &&
      source.scale > 0 &&
      target?.kind === "integer" &&
      target.min === 0n)
  );
};

/**
 * How a fallback that fits the target type is written (ADR 0065 Decision 6.5): by an `UPDATE` before
 * the `MODIFY` when the source type holds it, else by the fill of the expand/fill/contract layout,
 * or not at all (`undefined`) where that fill would not store what the `MODIFY` stores.
 */
export const fallbackPath = (
  from: DataType,
  to: DataType,
  value: TypeChangeLiteral,
): "fill" | "update" | undefined => {
  if (value === null || writableInSource(from, to, value as number | boolean | string)) {
    return "update";
  }
  return fillsAlike(from, to, value as number | boolean | string) ? "fill" : undefined;
};

/**
 * Why the fallback cannot leave the literal in the converted column (ADR 0065 Decision 6,
 * Precision g, and Decision 8, Precision k). The fill writes the literal into the new column, so the
 * CHECK constraints of the table before the change do not constrain it.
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
  let stored: ValueDomain = { null: "always", values: [] };
  if (value === null) {
    if (!nullable(before.column) || !nullable(after.column)) {
      return "A null fallback requires a nullable column before and after the change.";
    }
  } else {
    const numeric = numberOf(to) !== undefined || to.name === "year";
    const form = to.name === "boolean" ? "boolean" : numeric ? "number" : "string";
    const fits =
      typeof value === form && (!temporalNames.has(to.name) || isTemporalText(to, value as string))
        ? storedUnchanged(to, value as number | boolean | string)
        : undefined;
    if (fits === undefined) {
      return `The fallback literal does not fit the target type ${typeLabel(to)}.`;
    }
    stored = fits;
  }
  if (neverFitsSide(stored, after, to)) {
    return "The fallback literal violates a CHECK constraint.";
  }
  const path = fallbackPath(from, to, value);
  if (path === undefined) {
    return `The fallback literal is not a value of the source type ${typeLabel(from)}, in which the UPDATE writes it before the conversion; answer accept_failure.`;
  }
  if (path === "fill") {
    return undefined;
  }
  const written = writtenInSource(from, to, value);
  return written !== undefined && neverFitsSide(written, before, from)
    ? "The fallback literal violates a CHECK constraint of the table before the change, which the UPDATE must satisfy; answer accept_failure."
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
