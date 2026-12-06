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
    generation(after)?.properties.storage === "VIRTUAL" ||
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
    let scalarFits: Predicate;
    if (maxRounded !== undefined && maxRounded <= upper) {
      scalarFits = (value) => `${value} <> 'NaN'::numeric`;
      convertible = (value) =>
        dimensions === 0 ? scalarFits(value) : `('NaN'::numeric <> ALL (${value})) IS NOT FALSE`;
    } else {
      // round(v) is in range exactly on this open interval, including ties away from zero.
      scalarFits = within(0, `${lower}.5`, `${upper}.5`, "<", ">");
      convertible = within(dimensions, `${lower}.5`, `${upper}.5`, "<", ">");
    }
    if (scale !== 0) {
      const loses = (value: string) =>
        `CASE WHEN ${scalarFits(value)} THEN trunc(${value}) <> ${value} ELSE FALSE END`;
      // Static replay accepts a CTE whose SELECT unnests the array in its target list.
      loss = (value) =>
        dimensions === 0
          ? loses(value)
          : `EXISTS (WITH tcg AS (SELECT unnest(${value}) AS element) SELECT 1 FROM tcg WHERE element IS NOT NULL AND ${loses("element")})`;
    }
  } else {
    return undefined;
  }
  return {
    assignment,
    classification: loss ? "both" : convertible ? "may_fail" : "lossless",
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

type CheckValue = Decimal | NumericArray | boolean | null;
type Truth = boolean | null | undefined;

const decimalOrder = (left: Decimal, right: Decimal): number => {
  const a = left.digits * 10n ** BigInt(right.scale);
  const b = right.digits * 10n ** BigInt(left.scale);
  return a < b ? -1 : a > b ? 1 : 0;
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
    if (child === undefined || typeof child === "boolean") {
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
  const fallbackValue = (value: TypeChangeLiteral): CheckValue | undefined =>
    Array.isArray(value)
      ? numericArray(value.map(fallbackValue))
      : typeof value === "number"
        ? decimal(String(value))
        : value === null
          ? null
          : undefined;
  const column = fallbackValue(literal);
  const matches = (node: Expression): boolean =>
    node._tag === "ColumnReference" &&
    node.column === target.column.name &&
    (node.table === undefined || node.table === target.table.identity.name) &&
    (node.schema === undefined || node.schema === target.table.identity.schema);
  const operand = (node: Expression, columnComparison = false): CheckValue | undefined => {
    switch (node._tag) {
      case "ColumnReference":
        return matches(node) ? column : undefined;
      case "StringLiteral": {
        if (!columnComparison || targetType.dimensions) {
          return undefined;
        }
        const spelling = node.value.trim();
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
        return decimal(node.value.replaceAll("_", ""));
      case "UnaryExpression":
        return node.operand._tag === "NumericLiteral"
          ? decimal(`${node.operator === "-" ? "-" : ""}${node.operand.value.replaceAll("_", "")}`)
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
            ? compare(value, operand(element, matches(node.expression)), "=")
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
  if (type.schema !== undefined || (!limitsOf(type) && type.name !== "numeric")) {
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
