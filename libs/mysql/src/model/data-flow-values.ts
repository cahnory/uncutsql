// The lowering of MySQL expressions to values and conditions of the flow model (ADR 0048
// Decision 3), under the driver's sql_mode. What MySQL does not do as core's model says stays
// opaque.
import { identityCall, opaque } from "@uncutsql/core";
import type {
  ColumnRef,
  Condition,
  DatabaseColumn,
  DatabaseTable,
  SchemaValue,
  ValueExpression,
} from "@uncutsql/core";

import type { CastType } from "../codecs/expression/cast-type.ts";
import type { Expression, FunctionCall } from "../codecs/expression/types.ts";
import {
  constantOf,
  conversion,
  domainOfType,
  isLabelled,
  sameType,
  storedConstant,
  textTypes,
  typeLabel,
  typeOf,
} from "./data-flow-domains.ts";
import type { Constant, Stored } from "./data-flow-domains.ts";
import type { DataType } from "./data-type.ts";
import { foldKey } from "./names.ts";

export interface ValueContext {
  /** The columns an expression reads. */
  readonly reads: (node: unknown) => readonly ColumnRef[];
  /** The table whose row the expression reads; absent when it reads no row of it. */
  readonly table?: DatabaseTable | undefined;
  /**
   * How many assignments of the statement wrote each column before the expression: the `version` it
   * reads. A column without an entry is read as before the statement.
   */
  readonly versions?: ReadonlyMap<string, number>;
}

interface Typed {
  readonly type: DataType;
  readonly value: ValueExpression;
}

/** The volatile clock value. */
export const now: ValueExpression = {
  _tag: "Call",
  args: [],
  function: "now",
  mayError: false,
  volatile: true,
};

export const numeric: ReadonlySet<string> = new Set([
  "bigint",
  "boolean",
  "decimal",
  "double",
  "float",
  "int",
  "mediumint",
  "smallint",
  "tinyint",
  "year",
]);
const boundColumn = (value: Expression, context: ValueContext) =>
  value._tag === "ColumnReference"
    ? context.table?.columns.find((column) => column.key === foldKey(value.column))
    : undefined;

/** A read of `column`, a column of the context's table. */
const columnValue = (column: DatabaseColumn, context: ValueContext): ValueExpression => {
  const version = context.versions?.get(column.key);
  return {
    _tag: "Column",
    column: column.key,
    table: context.table!.identity,
    ...(version === undefined ? {} : { version }),
  };
};

/** A `Convert` to `to`, or the value itself when the types hold the same values. */
export const converted = (
  value: ValueExpression,
  from: DataType,
  to: DataType,
  kind: "explicit" | "implicit",
): ValueExpression => {
  const domain = domainOfType(to);
  return {
    _tag: "Convert",
    ...(domain ? { domain } : {}),
    ...conversion(from, to),
    from: typeLabel(from),
    kind,
    to: typeLabel(to),
    value,
  };
};

const offsetSpelling =
  /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)?)([+-](?:0\d|1[0-3]):[0-5]\d|[+-]14:00)$/;

/**
 * What a `TIMESTAMP` column stores for a date-time with its UTC offset, which names one instant;
 * `undefined` for another constant. MySQL accepts offsets from -14:00 to +14:00, and no -00:00.
 */
const offsetStored = (type: DataType, constant: Constant): Stored | undefined => {
  const match =
    constant.kind === "string" || constant.kind === "typed"
      ? offsetSpelling.exec(constant.text)
      : null;
  if (!match || match[2] === "-00:00") {
    return undefined;
  }
  const [, local, offset] = match;
  const found = storedConstant(type, {
    ...(constant as Exclude<Constant, { kind: "null" }>),
    text: local!,
  });
  const { altered } = found;
  return altered
    ? {
        altered: {
          stored: altered.stored.replace(/'$/, `${offset}'`),
          written: altered.written.replace(local!, `${local}${offset}`),
        },
      }
    : found;
};

/**
 * A constant as a column of `type` stores it. A `TIMESTAMP` reads a date or date-time without an
 * offset in the session time_zone, so no fit is proven, except for a `declared` default, which the
 * server converted when the column was declared.
 */
const literal = (constant: Constant, type: DataType, declared = false): ValueExpression => {
  if (constant.kind === "null") {
    return { _tag: "Null" };
  }
  const zoned = type.name === "timestamp";
  const offset = zoned ? offsetStored(type, constant) : undefined;
  const stored = offset ?? storedConstant(type, constant);
  const found = zoned && !offset && !declared && stored.domain ? {} : stored;
  const asNumber = Number(constant.text);
  const value: SchemaValue =
    constant.kind === "number" && String(asNumber) === constant.text ? asNumber : constant.text;
  return { _tag: "Literal", value, ...found };
};

/** A clock value of `type`, as a column of `column` stores it. */
const clock = (type: DataType, column: DataType): ValueExpression => {
  const fsp = (item: DataType) => ("fsp" in item ? item.fsp : 0);
  const stored =
    type.name === "date"
      ? column.name === "date"
      : (column.name === "datetime" || column.name === "timestamp") && fsp(type) <= fsp(column);
  return stored ? now : converted(now, type, column, "implicit");
};

const clockNames: Readonly<Record<string, "date" | "datetime">> = {
  CURRENT_DATE: "date",
  CURRENT_TIMESTAMP: "datetime",
  LOCALTIME: "datetime",
  LOCALTIMESTAMP: "datetime",
  NOW: "datetime",
};

const clockType = (name: string, fsp = 0): DataType | undefined => {
  const found = clockNames[name];
  return found === "date" ? { name: "date" } : found && { fsp, name: "datetime" };
};

/** The clock value `value` calls, with its type. */
const clockOf = (value: Expression): DataType | undefined => {
  if (value._tag === "KeywordFunction") {
    return clockType(value.name, value.fsp);
  }
  return value._tag === "FunctionCall" &&
    value.database === undefined &&
    value.arguments !== "*" &&
    value.arguments.length === 0 &&
    value.name.toUpperCase() === "NOW"
    ? clockType("NOW")
    : undefined;
};

const castType = (type: CastType): DataType | undefined => {
  switch (type.name) {
    case "signed":
      return { name: "bigint" };
    case "unsigned":
      return { name: "bigint", unsigned: true };
    case "char":
      return type.length === undefined
        ? { name: "longtext" }
        : { length: type.length, name: "varchar" };
    case "decimal":
      return { name: "decimal", precision: type.precision ?? 10, scale: type.scale ?? 0 };
    case "date":
      return { name: "date" };
    case "datetime":
    case "time":
      return { fsp: type.fsp ?? 0, name: type.name };
    case "double":
    case "real":
      return { name: "double" };
    case "json":
    case "year":
      return { name: type.name };
    // `FLOAT(p)` picks its type by precision, and `BINARY` pads.
    case "binary":
    case "float":
      return undefined;
  }
};

/** An argument of a text function: a text column or call, or a string or `NULL`. */
const textArgument = (value: Expression, context: ValueContext): Typed | undefined => {
  const constant = constantOf(value);
  if (constant) {
    if (constant.kind === "null") {
      return { type: { length: 0, name: "varchar" }, value: { _tag: "Null" } };
    }
    if (constant.kind !== "string") {
      return undefined;
    }
    const type: DataType = { length: [...constant.text].length, name: "varchar" };
    return { type, value: literal(constant, type) };
  }
  const found = typed(value, context);
  return found && textTypes.has(found.type.name) ? found : undefined;
};

/** A literal integer of at least `least`. */
const count = (value: Expression, least: number): ValueExpression | undefined => {
  const constant = constantOf(value);
  return constant?.kind === "number" &&
    /^\d+$/.test(constant.text) &&
    Number(constant.text) >= least
    ? literal(constant, { name: "bigint" })
    : undefined;
};

const call = (name: string, args: readonly ValueExpression[]): ValueExpression => ({
  _tag: "Call",
  args,
  function: name,
  mayError: false,
  volatile: false,
});

/** The MySQL functions of one text that mean what core's do, with the most arguments. */
const textFunctions: Readonly<Record<string, string>> = {
  lcase: "lower",
  lower: "lower",
  ltrim: "ltrim",
  rtrim: "rtrim",
  trim: "trim",
  ucase: "upper",
  upper: "upper",
};

const functionValue = (value: FunctionCall, context: ValueContext): Typed | undefined => {
  const { arguments: args, database, distinct } = value;
  if (args === "*" || distinct || database !== undefined) {
    return undefined;
  }
  const name = value.name.toLowerCase();
  const [first] = args;
  if (name === "coalesce" || (name === "ifnull" && args.length === 2)) {
    const found = alike(args, context);
    return found && { type: found.type, value: call("coalesce", found.values) };
  }
  if (name === "nullif" && args.length === 2) {
    const found = alike(args, context);
    // Text is compared by its collation, which core does not model.
    return found && numeric.has(found.type.name)
      ? { type: found.type, value: call("nullif", found.values) }
      : undefined;
  }
  const source = first && textArgument(first, context);
  if (name === "concat") {
    const found = args.map((item) => textArgument(item, context));
    if (!found.every((item) => item !== undefined) || found.length === 0) {
      return undefined;
    }
    const lengths = found.map(({ type }) => ("length" in type ? type.length : undefined));
    const total = lengths.reduce<number | undefined>(
      (sum, length) => (sum === undefined || length === undefined ? undefined : sum + length),
      0,
    );
    return {
      type: total === undefined ? { name: "longtext" } : { length: total, name: "varchar" },
      value: call(
        "concat",
        found.map((item) => item.value),
      ),
    };
  }
  if (!source) {
    return undefined;
  }
  // `LENGTH` counts bytes; these count characters, as core's `length` does.
  if ((name === "char_length" || name === "character_length") && args.length === 1) {
    return { type: { name: "bigint" }, value: call("length", [source.value]) };
  }
  if (name === "substr" || name === "substring" || name === "mid") {
    // MySQL counts a negative start from the end and returns nothing from 0 or for a negative
    // length, so only these positions mean what core's `substr` does.
    const positions = args.slice(1).map((item, index) => count(item, index === 0 ? 1 : 0));
    return positions.length > 0 &&
      positions.length <= 2 &&
      positions.every((item) => item !== undefined)
      ? { type: source.type, value: call("substr", [source.value, ...positions]) }
      : undefined;
  }
  const core = Object.hasOwn(textFunctions, name) ? textFunctions[name] : undefined;
  return core && args.length === 1
    ? { type: source.type, value: call(core, [source.value]) }
    : undefined;
};

/** Expressions of one type, constants stored in it unchanged; `undefined` otherwise. */
const alike = (items: readonly Expression[], context: ValueContext) => {
  const found = items.map((item) => (constantOf(item) ? undefined : typed(item, context)));
  if (found.some((item, index) => !item && !constantOf(items[index]!))) {
    return undefined;
  }
  const type = found.find((item) => item !== undefined)?.type;
  if (!type || found.some((item) => item && !sameType(item.type, type))) {
    return undefined;
  }
  const values = items.map((item, index) => {
    const own = found[index]?.value;
    if (own) {
      return own;
    }
    const value = literal(constantOf(item)!, type);
    return value._tag === "Literal" && !value.domain ? undefined : value;
  });
  return values.every((value) => value !== undefined) ? { type, values } : undefined;
};

const caseValue = (
  value: Extract<Expression, { readonly _tag: "CaseExpression" }>,
  results: readonly ValueExpression[],
  context: ValueContext,
): ValueExpression => ({
  _tag: "Case",
  branches: value.branches.map((branch, index) => ({
    // oxlint-disable-next-line unicorn/no-thenable -- ADR 0048 names the field.
    then: results[index]!,
    when:
      value.operand === undefined
        ? loweredCondition(branch.condition, context)
        : {
            _tag: "OpaqueCondition",
            reads: context.reads([value.operand, branch.condition]),
          },
  })),
  else: results.at(-1)!,
});

const results = (value: Extract<Expression, { readonly _tag: "CaseExpression" }>) => [
  ...value.branches.map((branch) => branch.result),
  value.else ?? ({ _tag: "NullLiteral" } as const),
];

/** A non-constant expression with its type; `undefined` when not modeled. */
const typed = (value: Expression, context: ValueContext): Typed | undefined => {
  switch (value._tag) {
    case "ColumnReference": {
      const column = boundColumn(value, context);
      return column && { type: typeOf(column), value: columnValue(column, context) };
    }
    case "CastExpression": {
      const type = castType(value.type);
      if (!type) {
        return undefined;
      }
      const inner = value.expression;
      const constant = constantOf(inner);
      if (constant?.kind === "null") {
        return { type, value: { _tag: "Null" } };
      }
      const found = constant
        ? constant.kind === "string"
          ? textArgument(inner, context)
          : undefined
        : typed(inner, context);
      if (found) {
        return { type, value: converted(found.value, found.type, type, "explicit") };
      }
      // An operand that is not modeled has no known type: the cast may raise or alter any value.
      const domain = domainOfType(type);
      return {
        type,
        value: {
          _tag: "Convert",
          ...(domain ? { domain } : {}),
          failure: "garbage",
          from: "unknown",
          kind: "explicit",
          mayError: true,
          to: typeLabel(type),
          value: opaque(context.reads(inner)),
        },
      };
    }
    case "CaseExpression": {
      const found = alike(results(value), context);
      return found && { type: found.type, value: caseValue(value, found.values, context) };
    }
    case "FunctionCall":
      return functionValue(value, context);
    default:
      return undefined;
  }
};

/** What a declared literal default stores in `column`. */
export const declaredValue = (value: Expression, column: DatabaseColumn): ValueExpression =>
  literal(constantOf(value)!, typeOf(column), true);

/** What an assignment of `value` stores in `column`; `undefined` when not modeled. */
export const assignedValue = (
  value: Expression,
  column: DatabaseColumn,
  context: ValueContext,
): ValueExpression | undefined => {
  const target = typeOf(column);
  const constant = constantOf(value);
  if (constant) {
    return literal(constant, target);
  }
  const time = clockOf(value);
  if (time) {
    return clock(time, target);
  }
  // Branches that are all constants are each stored in the column, when MySQL gives them one type.
  if (value._tag === "CaseExpression") {
    const constants = results(value).map(constantOf);
    const kinds = new Set(constants.flatMap((item) => (item?.kind === "null" ? [] : [item?.kind])));
    const [kind] = kinds;
    if (
      constants.every((item) => item !== undefined) &&
      kinds.size === 1 &&
      (kind !== "number" || numeric.has(target.name))
    ) {
      return caseValue(
        value,
        constants.map((item) => literal(item, target)),
        context,
      );
    }
  }
  const found = typed(value, context);
  if (!found) {
    return undefined;
  }
  // A call's domain carries no label of the column.
  const relabelled = found.value._tag === "Call" && isLabelled(target);
  return sameType(found.type, target) && !relabelled
    ? found.value
    : converted(found.value, found.type, target, "implicit");
};

type Comparison = Extract<Condition, { readonly _tag: "Compare" }>["op"];
const comparisons: Readonly<Record<string, Comparison>> = {
  "<": "<",
  "<=": "<=",
  "<>": "!=",
  "=": "=",
  ">": ">",
  ">=": ">=",
};

/**
 * Whether the column compares values as core does: a text collation that ignores case, accents or
 * trailing spaces equates different values.
 */
const exactComparison = (column: DatabaseColumn): boolean => {
  const type = typeOf(column);
  if (!textTypes.has(type.name) && type.name !== "enum" && type.name !== "set") {
    return type.name !== "json";
  }
  const { collation } = type as { readonly collation?: string };
  return collation === "utf8mb4_0900_bin" || collation === "binary";
};

/** A comparison operand beside `column`; `undefined` when not modeled. */
const operand = (
  value: Expression,
  column: DatabaseColumn,
  context: ValueContext,
): ValueExpression | undefined => {
  const other = boundColumn(value, context);
  if (other) {
    return sameType(typeOf(other), typeOf(column)) && exactComparison(other)
      ? columnValue(other, context)
      : undefined;
  }
  const constant = constantOf(value);
  if (!constant) {
    return undefined;
  }
  // A comparison reads both sides in the same session.
  const found = literal(constant, typeOf(column), true);
  return found._tag === "Literal" && !found.domain ? undefined : found;
};

/** The operands of nested `operator` expressions. */
const operands = (value: Expression, operator: "AND" | "OR"): readonly Expression[] =>
  value._tag === "LogicalExpression" && value.operator === operator
    ? [...operands(value.left, operator), ...operands(value.right, operator)]
    : [value];

/** A condition over the rows of the context's table. */
export const loweredCondition = (value: Expression, context: ValueContext): Condition => {
  const unmodeled: Condition = { _tag: "OpaqueCondition", reads: context.reads(value) };
  switch (value._tag) {
    case "IsExpression": {
      const column = value.test === "NULL" ? boundColumn(value.expression, context) : undefined;
      return column
        ? { _tag: "IsNull", negated: value.negated, value: columnValue(column, context) }
        : unmodeled;
    }
    case "NotExpression":
      return { _tag: "Not", condition: loweredCondition(value.operand, context) };
    case "LogicalExpression":
      return value.operator === "XOR"
        ? unmodeled
        : {
            _tag: value.operator === "AND" ? "And" : "Or",
            conditions: operands(value, value.operator).map((item) =>
              loweredCondition(item, context),
            ),
          };
    case "BinaryExpression": {
      const op = comparisons[value.operator];
      const left = boundColumn(value.left, context);
      const column = left ?? boundColumn(value.right, context);
      if (!op || !column || !exactComparison(column)) {
        return unmodeled;
      }
      const first = left ? columnValue(left, context) : operand(value.left, column, context);
      const second = operand(value.right, column, context);
      return first && second ? { _tag: "Compare", left: first, op, right: second } : unmodeled;
    }
    default:
      return unmodeled;
  }
};

/** Whether the server generates the value in the column's own type, so that it always fits. */
export const isGeneratedValue = (value: ValueExpression): boolean =>
  value === identityCall || value === now;
