import { schemaValueEqual } from "@uncutsql/core";
import type {
  DatabaseColumn,
  DatabaseMigration,
  DatabaseTable,
  TypeChange,
  TypeChangeClassification,
  TypeChangeLiteral,
  TypeChangeSupport,
} from "@uncutsql/core";

import type { Expression } from "../codecs/expression/types.ts";
import { dataTypeLabel as typeLabel } from "../model/data-type.ts";
import type { DataType } from "../model/data-type.ts";
import { canonicalDecimal } from "../model/functions.ts";
import { integerLimits } from "../model/sequences.ts";
import { castable, involvesExtensionType } from "./casts.ts";
import { expressionColumns, primaryKeyColumns } from "./names.ts";

const typeOf = (column: DatabaseColumn): DataType => column.dataType as unknown as DataType;
const constraint = (column: DatabaseColumn, kind: string) =>
  column.constraints.find((item) => item.kind === kind);
const generation = (column: DatabaseColumn) => constraint(column, "Generated");
const limitsOf = (type: DataType) =>
  Object.hasOwn(integerLimits, type.name) ? integerLimits[type.name] : undefined;

export const generatedReaders = (table: DatabaseTable, column: string) =>
  table.columns.filter((reader) =>
    expressionColumns(generation(reader)?.properties.expression).includes(column),
  );

type Predicate = (column: string) => string;

interface Conversion {
  /** PostgreSQL applies assignment casts to generated columns. */
  readonly assignment: boolean;
  readonly classification: TypeChangeClassification;
  readonly convertible?: Predicate;
  readonly loss?: Predicate;
}

/**
 * ALL preserves false when any element fails, and can otherwise yield NULL from a NULL element.
 * IS NOT FALSE admits the latter. Unlike a subquery, this also works inside ALTER TYPE USING.
 */
const within =
  (
    dimensions: number,
    lower: string,
    upper: string,
    lowerOperator = "<=",
    upperOperator = ">=",
  ): Predicate =>
  (value) =>
    dimensions === 0
      ? `${lower} ${lowerOperator} ${value} AND ${upper} ${upperOperator} ${value}`
      : `(${lower} ${lowerOperator} ALL (${value})) IS NOT FALSE AND (${upper} ${upperOperator} ALL (${value})) IS NOT FALSE`;

const isFloat = (type: DataType) => type.name === "real" || type.name === "double precision";
const floatBytes = (value: string) => `float8send((${value})::float8)`;

/** Decode in numeric arithmetic. The scientific spelling scales the exact integer without division. */
const exactFloat = (value: string): string => {
  const byte = (index: number) => `get_byte(${floatBytes(value)}, ${index})`;
  const exponent = `((${byte(0)} % 128) * 16 + ${byte(1)} / 16)`;
  const fraction = Array.from({ length: 7 }, (_, index) => {
    const digits = index === 0 ? `(${byte(1)} % 16)` : byte(index + 1);
    return `${digits}::bigint * ${256n ** BigInt(6 - index)}`;
  }).join(" + ");
  const shift = `(greatest(${exponent}, 1) - 1075)`;
  const significand = `(${fraction} + CASE WHEN ${exponent} = 0 THEN 0 ELSE 4503599627370496 END)`;
  const magnitude = `CASE WHEN ${shift} < 0 THEN
    (trim_scale(${significand} * power(5::numeric, -${shift}))::text || 'e' || ${shift}::text)::numeric
    ELSE ${significand} * power(2::numeric, ${shift}) END`;
  return `CASE WHEN ${exponent} = 2047 OR (${value}) = 0 THEN (${value})::numeric
    ELSE (1 - 2 * (${byte(0)} / 128)) * (${magnitude}) END`;
};

const negativeZero = (value: string) => `encode(${floatBytes(value)}, 'hex') = '8000000000000000'`;

const anyElement =
  (predicate: Predicate): Predicate =>
  (value) =>
    `EXISTS (WITH tcg AS (SELECT unnest(${value}) AS element) SELECT 1 FROM tcg WHERE element IS NOT NULL AND (${predicate("element")}))`;

const inputFits =
  (type: DataType, cast?: string): Predicate =>
  (value) =>
    `pg_input_is_valid(${cast === undefined ? value : `${value}::${cast}`}::text, '${typeLabel(type)}')`;

const scalarType = (type: DataType): DataType => ({ ...type, dimensions: 0 });

const fitsReal: Predicate = (value) =>
  `${value} = 0 OR ${value} IN ('NaN'::float8, 'Infinity'::float8, '-Infinity'::float8)
    OR (abs(${value}) > 7.006492321624085e-46::float8 AND abs(${value}) < 3.4028235677973366e38::float8)`;

// USING prohibits subqueries and unnest. In the binary array payload each element has a
// four-byte length (-1 for NULL), followed by its float8send bytes. Match the same intervals
// as fitsReal, ignoring the sign bit. The endpoints are 3690000000000000 and 47effffff0000000.
const fitsRealArray: Predicate = (value) => {
  const elements = [
    "[08]0{15}", // zero
    "[7f]ff[0-9a-f]{13}", // NaN or infinity
    "[3b]69(?!0{13})[0-9a-f]{13}",
    "[3b](?:6[a-f]|[7-9a-f][0-9a-f])[0-9a-f]{13}",
    "[4c](?:[0-6][0-9a-f]|7[0-9a-d])[0-9a-f]{13}",
    "[4c]7e(?!f{6})[0-9a-f]{13}",
  ].join("|");
  return `encode(substr(array_send(${value}), 13 + 8 * coalesce(array_ndims(${value}), 0)), 'hex')
    ~ '^(?:ffffffff|00000008(?:${elements}))*$'`;
};

const numericToFloatRisks = (source: DataType, target: DataType) => {
  if (!source.modifiers) {
    return { fails: true, loses: true };
  }
  const [precision, scale] = source.modifiers as readonly [number, number];
  const real = target.name === "real";
  // The endpoint is just below 10^(precision-scale). The smallest nonzero value is 10^-scale.
  const fails = precision - scale > (real ? 38 : 308) || scale > (real ? 45 : 323);
  const loses = scale !== 0 || 10n ** BigInt(precision) - 1n > 2n ** (real ? 24n : 53n);
  return { fails, loses };
};

const numericTypmodFails = (source: DataType, target: DataType): boolean => {
  if (!target.modifiers) {
    return false;
  }
  if (!source.modifiers) {
    return true; // Includes infinities, which bounded numeric does not admit.
  }
  const [q, r] = source.modifiers as readonly [number, number];
  const [p, s] = target.modifiers as readonly [number, number];
  if (s >= r) {
    return q - r > p - s;
  }
  const step = 10n ** BigInt(r - s);
  const endpoint = 10n ** BigInt(q) - 1n; // Units of 10^-r.
  const rounded = (endpoint + step / 2n) / step;
  return rounded >= 10n ** BigInt(p);
};

export const typeConversion = (
  before: DatabaseColumn,
  after: DatabaseColumn,
  table: DatabaseTable,
): Conversion | undefined => {
  const source = typeOf(before);
  const target = typeOf(after);
  if (
    schemaValueEqual(before.dataType, after.dataType) ||
    !castable(source, target) ||
    involvesExtensionType(source, target) ||
    generatedReaders(table, before.name).length !== 0
  ) {
    return undefined;
  }
  const assignment = generation(before) !== undefined || generation(after) !== undefined;
  const dimensions = target.dimensions ?? 0;
  const sourceLimits = limitsOf(source);
  const targetLimits = limitsOf(target);
  let convertible: Predicate | undefined;
  let loss: Predicate | undefined;
  let scalarFits: Predicate | undefined;
  if (sourceLimits && targetLimits) {
    const [lower, upper] = targetLimits;
    if (sourceLimits[0] < lower) {
      convertible = within(dimensions, String(lower), String(upper));
    }
  } else if (sourceLimits && target.name === "numeric") {
    if (target.modifiers) {
      const [precision, scale] = target.modifiers as readonly [number, number];
      const exponent = precision - scale;
      if (exponent <= 0 || -sourceLimits[0] >= 10n ** BigInt(exponent)) {
        const bound = `1e${exponent}`;
        convertible = within(dimensions, `-${bound}`, bound, "<", ">");
      }
    }
  } else if (source.name === "numeric" && targetLimits) {
    const [lower, upper] = targetLimits;
    const [precision, scale] = source.modifiers ?? [];
    // At scale zero the endpoint is 10^p - 1. At positive scale it rounds to
    // 10^(p-s), or to zero if s > p.
    const maxRounded =
      precision === undefined || scale === undefined
        ? undefined
        : precision < scale
          ? 0n
          : 10n ** BigInt(precision - scale) - (scale === 0 ? 1n : 0n);
    if (maxRounded !== undefined && maxRounded <= upper) {
      scalarFits = (value) => `${value} <> 'NaN'::numeric`;
      const finiteOrNull = scalarFits;
      convertible = (value) =>
        dimensions === 0 ? finiteOrNull(value) : `('NaN'::numeric <> ALL (${value})) IS NOT FALSE`;
    } else {
      // round(v) is in range exactly on this open interval, including ties away from zero.
      scalarFits = within(0, `${lower}.5`, `${upper}.5`, "<", ">");
      convertible = within(dimensions, `${lower}.5`, `${upper}.5`, "<", ">");
    }
    if (scale !== 0) {
      loss = (value) => `trunc(${value}) <> ${value}`;
    }
  } else if (sourceLimits && isFloat(target)) {
    const consecutive = 2n ** (target.name === "real" ? 24n : 53n);
    if (-sourceLimits[0] > consecutive) {
      loss = (value) => `${exactFloat(`${value}::${target.name}`)} <> ${value}::numeric`;
    }
  } else if (source.name === "numeric" && isFloat(target)) {
    const { fails, loses } = numericToFloatRisks(source, target);
    if (fails) {
      convertible = inputFits(target);
      scalarFits = inputFits(scalarType(target));
    }
    if (loses) {
      loss = (value) => `${exactFloat(`${value}::${target.name}`)} <> ${value}`;
    }
  } else if (source.name === "double precision" && target.name === "real") {
    scalarFits = fitsReal;
    convertible = dimensions === 0 ? fitsReal : fitsRealArray;
    loss = (value) => `${value}::real::float8 <> ${value}`;
  } else if (isFloat(source) && targetLimits) {
    const [lower, upper] = targetLimits;
    const roundedFits = within(0, `${lower}::float8`, `${upper + 1n}::float8`, "<=", ">");
    scalarFits = (value) => roundedFits(`round(${value}::float8)`);
    // At the int2 and int4 endpoints the float8 half-ties are representable. The lower
    // endpoint is even, so its tie fits. At the int8 endpoints there are no fractional floats.
    convertible =
      dimensions === 0
        ? scalarFits
        : target.name === "bigint"
          ? within(dimensions, `${lower}::float8`, `${upper + 1n}::float8`, "<=", ">")
          : within(dimensions, `${lower}.5::float8`, `${upper}.5::float8`, "<=", ">");
    loss = (value) =>
      `${value}::${target.name}::numeric <> ${exactFloat(value)} OR ${negativeZero(value)}`;
  } else if (isFloat(source) && target.name === "numeric") {
    if (target.modifiers) {
      convertible = inputFits(target, dimensions === 0 ? "numeric" : "numeric[]");
      scalarFits = inputFits(scalarType(target), "numeric");
    }
    loss = (value) =>
      `${value}::${typeLabel(scalarType(target))} <> ${exactFloat(value)} OR ${negativeZero(value)}`;
  } else if (source.name === "numeric" && target.name === "numeric") {
    if (numericTypmodFails(source, target)) {
      convertible = inputFits(target);
      scalarFits = inputFits(scalarType(target));
    }
    if (target.modifiers && (!source.modifiers || target.modifiers[1]! < source.modifiers[1]!)) {
      loss = (value) => `${value}::${typeLabel(scalarType(target))} <> ${value}`;
    }
  } else if (source.name === "real" && target.name === "double precision") {
    // Widening preserves the entire real domain, including signed zero and special values.
  } else {
    return undefined;
  }
  if (generation(after)?.properties.storage === "VIRTUAL") {
    return { assignment: true, classification: "lossless" };
  }
  if (loss) {
    const loses = loss;
    const fits = scalarFits;
    const safeLoss: Predicate = fits
      ? (value) => `CASE WHEN ${fits(value)} THEN ${loses(value)} ELSE FALSE END`
      : loses;
    loss = dimensions === 0 ? safeLoss : anyElement(safeLoss);
  }
  return {
    assignment,
    classification: loss
      ? convertible
        ? "both"
        : "may_lose"
      : convertible
        ? "may_fail"
        : "lossless",
    ...(convertible === undefined ? {} : { convertible }),
    ...(loss === undefined ? {} : { loss }),
  };
};

export interface TypeChangeGuard {
  readonly kind: "type_change_failure" | "type_change_loss";
  readonly predicate: Predicate;
}

export interface TypeChangeAction {
  readonly guards: readonly TypeChangeGuard[];
  readonly label: string;
  readonly using?: (column: string, type: string) => string;
}

export const typeChangeAction = (
  conversion: Conversion,
  label: string,
  answer: NonNullable<DatabaseMigration["typeChanges"]>[number] | undefined,
): TypeChangeAction => {
  const { assignment, convertible, loss } = conversion;
  const guards: TypeChangeGuard[] = [];
  if (convertible && answer?.failure && "action" in answer.failure) {
    guards.push({
      kind: "type_change_failure",
      predicate: (column) => `${column} IS NOT NULL AND NOT (${convertible(column)})`,
    });
  }
  if (loss && answer?.loss === "guard") {
    guards.push({
      kind: "type_change_loss",
      predicate: (column) => `${column} IS NOT NULL AND ${loss(column)}`,
    });
  }
  const fallback =
    answer?.failure && "fallback" in answer.failure ? answer.failure.fallback : undefined;
  const using = (column: string, type: string) =>
    fallback && convertible
      ? `CASE WHEN ${column} IS NULL THEN NULL WHEN ${convertible(column)} THEN ${column}::${type} ELSE ${literalSql(fallback.literal)}::${type} END`
      : `${column}::${type}`;
  return { guards, label, ...(assignment ? {} : { using }) };
};

const literalSql = (literal: TypeChangeLiteral): string =>
  Array.isArray(literal)
    ? `ARRAY[${literal.map(literalSql).join(", ")}]`
    : typeof literal === "number"
      ? `(${literal})`
      : "NULL";

interface Decimal {
  readonly digits: bigint;
  readonly scale: number;
}

const decimal = (value: string): Decimal | undefined => {
  const negative = value.startsWith("-");
  const spelling = canonicalDecimal(negative ? value.slice(1) : value);
  if (spelling === undefined) {
    return undefined;
  }
  const [whole, fraction = ""] = spelling.split(".");
  return { digits: BigInt(`${negative ? "-" : ""}${whole}${fraction}`), scale: fraction.length };
};

const binaryDecimal = (value: number): Decimal => {
  const buffer = new DataView(new ArrayBuffer(8));
  buffer.setFloat64(0, value);
  const bits = buffer.getBigUint64(0);
  const exponent = Number((bits >> 52n) & 2047n);
  const fraction = bits & (2n ** 52n - 1n);
  const shift = Math.max(exponent, 1) - 1075;
  const signed =
    (exponent === 0 ? fraction : 2n ** 52n + fraction) * (bits >> 63n === 0n ? 1n : -1n);
  return shift >= 0
    ? { digits: signed * 2n ** BigInt(shift), scale: 0 }
    : { digits: signed * 5n ** BigInt(-shift), scale: -shift };
};

const fitsNumber = (type: DataType, value: TypeChangeLiteral): boolean => {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    (Number.isInteger(value) && !Number.isSafeInteger(value))
  ) {
    return false;
  }
  const limits = limitsOf(type);
  if (limits) {
    return Number.isInteger(value) && BigInt(value) >= limits[0] && BigInt(value) <= limits[1];
  }
  if (isFloat(type)) {
    return (
      !Object.is(value, -0) &&
      (type.name !== "real" || Math.fround(value) === value) &&
      decimalOrder(decimal(String(value))!, binaryDecimal(value)) === 0
    );
  }
  if (!type.modifiers) {
    return true;
  }
  const [precision, scale] = type.modifiers as readonly [number, number];
  const parsed = decimal(String(value))!;
  if (parsed.digits === 0n) {
    return true;
  }
  const magnitude = parsed.digits < 0n ? -parsed.digits : parsed.digits;
  return parsed.scale <= scale && String(magnitude).length - parsed.scale <= precision - scale;
};

/** PostgreSQL's runtime array rank limit, independent of the declared rank. */
const maxArrayDimensions = 6;

/** PostgreSQL arrays must be rectangular. A zero-length array has no stored dimensions. */
const arrayShape = (
  type: DataType,
  literal: TypeChangeLiteral,
  dimensions: number,
): string | undefined => {
  if (dimensions === 0) {
    return literal === null || fitsNumber(type, literal) ? "" : undefined;
  }
  if (!Array.isArray(literal)) {
    return undefined;
  }
  const children = literal.map((element) => arrayShape(type, element, dimensions - 1));
  return children.some((child) => child === undefined || child === "0/" || child !== children[0])
    ? undefined
    : `${literal.length}/${children[0] ?? ""}`;
};

interface NumericArray {
  readonly dimensions: readonly number[];
  readonly elements: readonly (Decimal | null)[];
}

type CheckValue = Decimal | NumericArray | number | boolean | null;
type Truth = boolean | null | undefined;

const decimalOrder = (left: Decimal, right: Decimal): number => {
  const a = left.digits * 10n ** BigInt(right.scale);
  const b = right.digits * 10n ** BigInt(left.scale);
  return a < b ? -1 : a > b ? 1 : 0;
};

const floatOperand = (spelling: string, real: boolean): number | undefined => {
  const parsed = decimal(spelling.replace(/^\+/, ""));
  if (parsed === undefined) {
    if (/^[+-]?(?:inf|infinity)$/i.test(spelling)) {
      return spelling.startsWith("-") ? -Infinity : Infinity;
    }
    return /^nan$/i.test(spelling) ? NaN : undefined;
  }
  const approximation = Number(spelling);
  if (!Number.isFinite(approximation) || (approximation === 0 && parsed.digits !== 0n)) {
    return undefined;
  }
  if (!real) {
    return approximation;
  }
  const rounded = Math.fround(approximation);
  const magnitude = Math.abs(approximation);
  const overflow = 2 ** 128 - 2 ** 103;
  if (magnitude > overflow) {
    return undefined;
  }
  const halfStep = 2 ** (Math.max(-126, Math.floor(Math.log2(magnitude))) - 24);
  const midpoint = magnitude === overflow || Math.abs(approximation - rounded) === halfStep;
  // Decimal input rounds straight to real. Correct a binary64 approximation at a real midpoint.
  const order = midpoint ? decimalOrder(parsed, binaryDecimal(approximation)) : 0;
  const result =
    Math.sign(rounded - approximation) === -order
      ? Math.fround(approximation + (order * halfStep) / 2)
      : rounded;
  return Number.isFinite(result) && (result !== 0 || parsed.digits === 0n) ? result : undefined;
};

const arrayOrder = (left: NumericArray, right: NumericArray): number => {
  for (let index = 0; index < Math.min(left.elements.length, right.elements.length); index++) {
    const a = left.elements[index]!;
    const b = right.elements[index]!;
    const order = a === null ? Number(b !== null) : b === null ? -1 : decimalOrder(a, b);
    if (order !== 0) {
      return order;
    }
  }
  return (
    left.elements.length - right.elements.length ||
    left.dimensions.length - right.dimensions.length ||
    left.dimensions.reduce((order, length, index) => order || length - right.dimensions[index]!, 0)
  );
};

/** Match ARRAY's rectangular layout. Both operands have PostgreSQL's default lower bound of 1. */
const numericArray = (children: readonly (CheckValue | undefined)[]): NumericArray | undefined => {
  const elements: (Decimal | null)[] = [];
  const dimensions = children.length ? [children.length] : [];
  for (const child of children) {
    if (child === undefined || typeof child === "boolean" || typeof child === "number") {
      return undefined;
    }
    if (child !== null && "elements" in child) {
      if (child.dimensions.length === 0) {
        return undefined;
      }
      if (elements.length === 0) {
        dimensions.push(...child.dimensions);
      }
      if (!schemaValueEqual(dimensions.slice(1), child.dimensions)) {
        return undefined;
      }
      for (const element of child.elements) {
        elements.push(element);
      }
    } else {
      if (dimensions.length > 1) {
        return undefined;
      }
      elements.push(child);
    }
  }
  return { dimensions, elements };
};

const compare = (
  left: CheckValue | undefined,
  right: CheckValue | undefined,
  operator: string,
): Truth => {
  if (!["=", "<>", "<", ">", "<=", ">="].includes(operator)) {
    return undefined;
  }
  if (left === undefined || right === undefined) {
    return undefined;
  }
  if (left === null || right === null) {
    return null;
  }
  let order: number;
  if (typeof left === "boolean" && typeof right === "boolean") {
    order = Number(left) - Number(right);
  } else if (typeof left === "number" && typeof right === "number") {
    order = Number.isNaN(left)
      ? Number(!Number.isNaN(right))
      : Number.isNaN(right)
        ? -1
        : left < right
          ? -1
          : Number(left > right);
  } else if (typeof left === "object" && typeof right === "object") {
    if ("digits" in left && "digits" in right) {
      order = decimalOrder(left, right);
    } else if ("elements" in left && "elements" in right) {
      order = arrayOrder(left, right);
    } else {
      return undefined;
    }
  } else {
    return undefined;
  }
  switch (operator) {
    case "=":
      return order === 0;
    case "<>":
      return order !== 0;
    case "<":
      return order < 0;
    case ">":
      return order > 0;
    case "<=":
      return order <= 0;
    case ">=":
      return order >= 0;
    default:
      return undefined;
  }
};

const negate = (value: Truth, negated: boolean): Truth =>
  typeof value === "boolean" && negated ? !value : value;

const logical = (left: Truth, right: Truth, and: boolean): Truth => {
  if (left === undefined || right === undefined) {
    return undefined;
  }
  if (left === !and || right === !and) {
    return !and;
  }
  return left === null || right === null ? null : and;
};

const check = (
  target: TypeChange["after"],
  literal: TypeChangeLiteral,
  expression: Expression,
): Truth => {
  const targetType = typeOf(target.column);
  const floatColumn = !targetType.dimensions && isFloat(targetType);
  const fallbackValue = (value: TypeChangeLiteral): CheckValue | undefined =>
    Array.isArray(value)
      ? numericArray(value.map(fallbackValue))
      : typeof value === "number"
        ? floatColumn
          ? value
          : decimal(String(value))
        : value === null
          ? null
          : undefined;
  const column = fallbackValue(literal);
  const matches = (node: Expression): boolean =>
    node._tag === "ColumnReference" &&
    node.column === target.column.name &&
    (node.table === undefined || node.table === target.table.identity.name) &&
    (node.schema === undefined || node.schema === target.table.identity.schema);
  const operand = (
    node: Expression,
    columnComparison = false,
    commonFloatType = false,
  ): CheckValue | undefined => {
    const number = (spelling: string) =>
      floatColumn && columnComparison
        ? floatOperand(spelling, commonFloatType && targetType.name === "real")
        : decimal(spelling);
    switch (node._tag) {
      case "ColumnReference":
        return matches(node) ? column : undefined;
      case "StringLiteral": {
        if (!columnComparison || targetType.dimensions) {
          return undefined;
        }
        const spelling = node.value.trim();
        if (floatColumn) {
          return floatOperand(spelling, targetType.name === "real");
        }
        if (targetType.name === "numeric") {
          return decimal(spelling.replace(/^\+/, ""));
        }
        const limits = limitsOf(targetType);
        if (!limits || !/^[+-]?\d+$/.test(spelling)) {
          return undefined;
        }
        const digits = BigInt(spelling);
        return digits >= limits[0] && digits <= limits[1] ? { digits, scale: 0 } : undefined;
      }
      case "ArrayExpression":
        return expressionColumns(node).length === 0
          ? numericArray(node.elements.map((element) => operand(element)))
          : undefined;
      case "NumericLiteral":
        return number(node.value.replaceAll("_", ""));
      case "UnaryExpression":
        return node.operand._tag === "NumericLiteral"
          ? number(`${node.operator === "-" ? "-" : ""}${node.operand.value.replaceAll("_", "")}`)
          : undefined;
      case "BooleanLiteral":
        return node.value;
      case "NullLiteral":
        return null;
      default:
        return evaluate(node);
    }
  };
  const evaluate = (node: Expression): Truth => {
    switch (node._tag) {
      case "BooleanLiteral":
        return node.value;
      case "NullLiteral":
        return null;
      case "BinaryExpression":
        return compare(
          operand(node.left, matches(node.right)),
          operand(node.right, matches(node.left)),
          node.operator,
        );
      case "LogicalExpression":
        return logical(evaluate(node.left), evaluate(node.right), node.operator === "AND");
      case "NotExpression":
        return negate(evaluate(node.operand), true);
      case "IsExpression": {
        if (node.test !== "NULL") {
          return undefined;
        }
        if (matches(node.expression)) {
          return negate(literal === null, node.negated);
        }
        const value = operand(node.expression);
        return value === undefined ? undefined : negate(value === null, node.negated);
      }
      case "BetweenExpression": {
        const value = operand(node.expression);
        return negate(
          logical(
            compare(value, operand(node.low, matches(node.expression)), ">="),
            compare(value, operand(node.high, matches(node.expression)), "<="),
            true,
          ),
          node.negated,
        );
      }
      case "InExpression": {
        const value = operand(node.expression);
        const results = node.list.map((element) =>
          expressionColumns(element).length === 0
            ? compare(value, operand(element, matches(node.expression), node.list.length > 1), "=")
            : undefined,
        );
        return negate(
          results.reduce((left, right) => logical(left, right, false), false),
          node.negated,
        );
      }
      default:
        return undefined;
    }
  };
  return evaluate(expression);
};

const validateFallback = (change: TypeChange, literal: TypeChangeLiteral): string | undefined => {
  const { after, before } = change;
  if (generation(before.column) || generation(after.column)) {
    return "A fallback cannot be written to a generated column.";
  }
  const type = typeOf(after.column);
  const target = typeLabel(type);
  if (type.schema !== undefined || (!limitsOf(type) && type.name !== "numeric" && !isFloat(type))) {
    return `Fallback literals are not supported for the target type ${target}.`;
  }
  if (literal === null) {
    if (
      constraint(after.column, "NotNull") ||
      constraint(after.column, "Identity") ||
      primaryKeyColumns(after.table)?.includes(after.column.name)
    ) {
      return "A null fallback requires a nullable target column.";
    }
  } else if (
    (Array.isArray(literal) &&
      literal.length !== 0 &&
      (type.dimensions ?? 0) > maxArrayDimensions) ||
    arrayShape(type, literal, type.dimensions ?? 0) === undefined
  ) {
    return `The fallback literal does not fit the target type ${target}.`;
  }
  const constraints = [
    ...after.table.constraints,
    ...after.table.columns.flatMap((column) => column.constraints),
  ];
  if (
    constraints.some(
      (item) =>
        item.kind === "Check" &&
        item.properties.expression !== undefined &&
        check(after, literal, item.properties.expression as unknown as Expression) === false,
    )
  ) {
    return "The fallback literal violates a CHECK constraint.";
  }
  return undefined;
};

export const typeChange: TypeChangeSupport = {
  classify: ({ after, before }) =>
    typeConversion(before.column, after.column, before.table)?.classification,
  displayTypes: ({ after, before }) => ({
    source: typeLabel(typeOf(before.column)),
    target: typeLabel(typeOf(after.column)),
  }),
  validateFallback,
};
