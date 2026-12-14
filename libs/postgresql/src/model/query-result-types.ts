// Query result typing (ADR 0054 Decisions 6.2 and 6.3): the names and types of the result columns
// of a query, as PostgreSQL gives them to the columns of `CREATE TABLE … AS`. The scope (tables,
// views, CTEs, derived tables, joins) is the one the enum literals walk reads (`enum-literals.ts`),
// with these output rules in place of its own.
import { Result } from "effect";

import { extensionObjects, tableKey } from "@uncutsql/core";
import type { DatabaseFunction, DatabaseSchema } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { CreateTableAs } from "../codecs/create-table/types.ts";
import type { Expression } from "../codecs/expression/types.ts";
import type { IntoClause, Query, QueryBody, QueryOperand } from "../codecs/query/types.ts";
import type { Insert, QueryStatement } from "../codecs/session-data.ts";
import { isRegclass, typeNames } from "../codecs/type-name.ts";
import type { CastTypeName } from "../codecs/type-name.ts";
import {
  dataTypeLabel,
  isCompositeDataType,
  isEnumDataType,
  isUserDataType,
  toDataType,
} from "./data-type.ts";
import type { DataType } from "./data-type.ts";
import { columnType, modelRelation, outputColumns } from "./enum-literals.ts";
import type { Columns, Environment, OutputRules, Record_ } from "./enum-literals.ts";
import { extensionFunctions, extensionType } from "./extensions/catalog.ts";
import { acceptsExtensionCall } from "./extensions/functions.ts";
import { argumentsOf, isProperties } from "./functions.ts";
import { defaultNamespace, relationIdentity } from "./identity.ts";
import { attributesOf } from "./types.ts";
import { resolveQuery } from "./views.ts";

/** A result column's type, or `untyped` when the dialect cannot give it as PostgreSQL does. */
export type QueryResultType = DataType | "untyped";

/** A result column: its name as PostgreSQL gives it, and its type. */
export interface QueryResultColumn {
  readonly name: string;
  readonly type: QueryResultType;
}

/**
 * The type of a bare string literal or `NULL`, until a context resolves it: the other operands of
 * a union, or `text`. Compared by identity.
 */
const literal: DataType = Object.freeze({ name: "text" as const });
const text: DataType = { name: "text" };

/** A type, `literal`, or `undefined` for one the dialect cannot give. */
type Typed = DataType | undefined;

const resolved = (type: Typed): Typed => (type === literal ? text : type);

const bare = (type: DataType): DataType => {
  const { modifiers: _modifiers, ...rest } = type as DataType & { modifiers?: unknown };
  return rest as DataType;
};

const builtin = (type: DataType): boolean => type.schema === undefined && type.kind === undefined;

/** The names of the plain (not array) built-in types, by the kind that decides how they mix. */
const plain = (type: Typed, names: readonly string[]): boolean =>
  type !== undefined && builtin(type) && type.dimensions === undefined && names.includes(type.name);

const numerics = ["smallint", "integer", "bigint", "numeric", "real", "double precision"];
const strings = ["text", "character varying", "character"];
const integers = numerics.slice(0, 3);
const dateTimes = ["date", "timestamp without time zone", "timestamp with time zone"];
const families: readonly (readonly string[])[] = [
  dateTimes,
  ["time without time zone", "time with time zone"],
];
/** Groups whose members have a cross-type `=` operator, so `NULLIF` keeps its left type. */
const crossEqual: readonly (readonly string[])[] = [
  integers,
  ["real", "double precision"],
  dateTimes,
];

const same = (left: DataType, right: DataType): boolean =>
  dataTypeLabel(bare(left)) === dataTypeLabel(bare(right));

/**
 * The type PostgreSQL's union resolution (`select_common_type`) keeps of two: the same base type,
 * the wider of two numbers or two date and time types, or the first of two strings (they convert
 * both ways); `undefined` where it fails.
 */
const pairType = (first: DataType, second: DataType): Typed => {
  if (same(first, second)) {
    return first;
  }
  if (plain(first, numerics) && plain(second, numerics)) {
    return numerics.indexOf(second.name) > numerics.indexOf(first.name) ? second : first;
  }
  if (plain(first, strings) && plain(second, strings)) {
    return first;
  }
  const family = families.find((names) => plain(first, names) && plain(second, names));
  return family === undefined
    ? undefined
    : family.indexOf(second.name) > family.indexOf(first.name)
      ? second
      : first;
};

/**
 * `CASE`, `GREATEST`, `LEAST`, set operations and `VALUES` columns: one type for all the inputs.
 * Unknown inputs take the other type; the modifiers stay only when every input has the same type
 * and modifiers; `undefined` where PostgreSQL fails or an input is not typed.
 */
const union = (inputs: readonly Typed[]): Typed => {
  if (inputs.includes(undefined)) {
    return undefined;
  }
  const known = inputs.filter((input) => input !== literal) as DataType[];
  const [first, ...others] = known;
  if (first === undefined) {
    return literal;
  }
  let chosen: Typed = first;
  for (const next of others) {
    chosen = chosen && pairType(chosen, next);
  }
  if (chosen === undefined) {
    return undefined;
  }
  const exact = inputs.every((input) => dataTypeLabel(input!) === dataTypeLabel(chosen));
  // A bare `character` is `bpchar`, which a model type cannot write.
  return exact ? chosen : chosen.name === "character" ? undefined : bare(chosen);
};

/** The built-in type, with no modifier. */
const named = (name: string): DataType => ({ name }) as DataType;

const boolean = named("boolean");
const integer = named("integer");

const arrayOf = (type: DataType): DataType =>
  type.dimensions === undefined ? { ...type, dimensions: 1 } : type;

/** An integer literal: `integer` within int4, `bigint` within int8, else `numeric`. */
const numericLiteral = (written: string, negative: boolean): DataType => {
  if (/^[0-9]+$/.test(written)) {
    const value = negative ? -BigInt(written) : BigInt(written);
    if (value >= -(2n ** 31n) && value < 2n ** 31n) {
      return integer;
    }
    if (value >= -(2n ** 63n) && value < 2n ** 63n) {
      return named("bigint");
    }
  }
  return named("numeric");
};

/** The number `left op right` is: the wider integer, `numeric`, `real` or `double precision`. */
const arithmetic = (operator: string, left: Typed, right: Typed): Typed => {
  const [one, other] =
    left === literal ? [right, right] : right === literal ? [left, left] : [left, right];
  if (!plain(one, numerics) || !plain(other, numerics)) {
    return undefined;
  }
  const ranks = [one!, other!].map((type) => numerics.indexOf(type.name));
  const widest = Math.max(...ranks);
  const lowest = Math.min(...ranks);
  if (operator === "^") {
    return widest === 3 && ranks.every((rank) => rank <= 3)
      ? named("numeric")
      : named("double precision");
  }
  if (widest <= 3) {
    return named(numerics[widest]!);
  }
  // `real` with `real` stays `real`; with an integer or `double precision` it is `double precision`.
  if (widest === 5 || lowest === 4) {
    return named(lowest === 4 && widest === 4 ? "real" : "double precision");
  }
  return lowest === 3 ? undefined : named("double precision");
};

const comparisons: ReadonlySet<string> = new Set([
  "<",
  "<=",
  "<>",
  "=",
  ">",
  ">=",
  "!~",
  "!~*",
  "!~~",
  "!~~*",
  "?",
  "@>",
  "~",
  "~*",
  "~~",
  "~~*",
]);

const booleanTags: ReadonlySet<string> = new Set([
  "BetweenExpression",
  "DistinctExpression",
  "ExistsExpression",
  "InExpression",
  "InSubquery",
  "IsExpression",
  "LogicalExpression",
  "NotExpression",
  "PatternExpression",
  "QuantifiedComparison",
  "QuantifiedSubquery",
]);

/** The name PostgreSQL gives a type: the last word of the type name as parsed. */
const internalNames: Readonly<Record<string, string>> = {
  bigint: "int8",
  boolean: "bool",
  character: "bpchar",
  "character varying": "varchar",
  "double precision": "float8",
  integer: "int4",
  real: "float4",
  smallint: "int2",
  "timestamp without time zone": "timestamp",
  "timestamp with time zone": "timestamptz",
  "time without time zone": "time",
  "time with time zone": "timetz",
};

const typeColumnName = (type: CastTypeName): string => {
  const { modifiers, name } = type as { modifiers?: readonly number[]; name: string };
  return name === "float"
    ? (modifiers?.[0] ?? 53) <= 24
      ? "float4"
      : "float8"
    : (internalNames[name] ?? name);
};

/** The names the SQL value functions give their columns. */
const valueFunctionTypes: Readonly<Record<string, string | undefined>> = {
  CURRENT_DATE: "date",
  CURRENT_TIME: "time with time zone",
  CURRENT_TIMESTAMP: "timestamp with time zone",
  LOCALTIME: "time without time zone",
  LOCALTIMESTAMP: "timestamp without time zone",
};

/**
 * The name PostgreSQL gives the column of an expression (`FigureColname`) and how sure it is: 2 for
 * a column, a function or a label, 1 for a key word or a type, 0 for none.
 */
export const figure = (
  expression: Expression,
): readonly [name: string | undefined, strength: number] => {
  switch (expression._tag) {
    case "ColumnReference": {
      return [expression.column, 2];
    }
    case "FunctionCall": {
      return [expression.name, 2];
    }
    case "SqlValueFunction": {
      return [expression.name.toLowerCase(), 2];
    }
    case "MergeActionCall": {
      return ["merge_action", 2];
    }
    case "CollateExpression":
    case "SubscriptExpression": {
      return figure(expression.expression);
    }
    case "FieldSelection": {
      return [expression.field, 2];
    }
    case "CastExpression": {
      const inner = figure(expression.expression);
      return inner[1] <= 1 ? [typeColumnName(expression.type), 1] : inner;
    }
    case "TypedLiteral": {
      return [typeColumnName(expression.type), 1];
    }
    case "CaseExpression": {
      const inner = expression.else === undefined ? undefined : figure(expression.else);
      return inner !== undefined && inner[1] > 1 ? inner : ["case", 1];
    }
    case "ConditionalExpression": {
      return [expression.function.toLowerCase(), expression.function === "NULLIF" ? 2 : 1];
    }
    case "ArrayExpression":
    case "ArraySubquery": {
      return ["array", 1];
    }
    case "RowExpression": {
      return ["row", 1];
    }
    case "ExistsExpression": {
      return ["exists", 1];
    }
    case "ScalarSubquery": {
      const body = expression.query.body;
      const first = body._tag === "SelectCore" ? body.columns[0] : undefined;
      return first?._tag === "ExpressionColumn"
        ? first.label === undefined
          ? figure(first.expression)
          : [first.label, 2]
        : [undefined, 0];
    }
    default: {
      return [undefined, 0];
    }
  }
};

/** What a declared function returns: its type without modifiers, as a call gives it. */
const declaredResult = (fn: DatabaseFunction): Typed => {
  const { returns } = fn.definition as { readonly returns?: unknown };
  if (!isProperties(returns) || returns["setOf"] === true || returns["table"] !== undefined) {
    return undefined;
  }
  if (
    argumentsOf(fn).some((argument) => argument["mode"] === "out" || argument["mode"] === "inout")
  ) {
    return undefined;
  }
  const type = returns["type"];
  if (!isRecord(type) || typeof type["name"] !== "string") {
    return undefined;
  }
  const typed = type as unknown as DataType;
  const known = isEnumDataType(typed)
    ? true
    : typed.schema === undefined
      ? (typeNames as readonly string[]).includes(typed.name)
      : extensionType(typed.name) !== undefined;
  // A result `character` is a bare `bpchar`, which a model type cannot write.
  return known && typed.name !== "character" ? bare(typed) : undefined;
};

/** The one type all of `types` are, or `undefined`. */
const agreed = (types: readonly Typed[]): Typed =>
  types.length > 0 && types.every((type) => type !== undefined && same(type, types[0]!))
    ? types[0]
    : undefined;

/** What PostgreSQL refuses in an expression when it types it (ADR 0057 Settled question 2). */
export interface ExpressionProblem {
  readonly code: "IncompatibleChange" | "UndeclaredColumn";
  readonly message: string;
}

/** The built-in types without a subscript handler: `cannot subscript type …` (42804). */
const unsubscriptable: readonly string[] = [
  ...numerics,
  ...strings,
  ...dateTimes,
  ...families.flat(),
  "boolean",
  "bytea",
  "interval",
  "json",
  "uuid",
];

const withoutDimensions = (type: DataType): DataType => {
  const { dimensions: _dimensions, ...rest } = type as DataType & { dimensions?: number };
  return rest as DataType;
};

const resultRules = (
  structure: DatabaseSchema,
  problems: Map<string, ExpressionProblem>,
): OutputRules => {
  const types = new Map((structure.types ?? []).map((type) => [tableKey(type.identity), type]));
  const problem = (found: ExpressionProblem) => {
    problems.set(found.message, found);
  };
  const functions = [...(structure.externals?.functions ?? []), ...(structure.functions ?? [])];
  const declaredExtensions = new Map(
    extensionObjects(structure).map((extension) => [extension.name, extension]),
  );

  const callResult = (
    call: Extract<Expression, { _tag: "FunctionCall" }>,
    env: Environment,
  ): Typed => {
    const { name, schema } = call;
    const args = call.arguments === "*" ? [] : call.arguments;
    const count = call.arguments === "*" ? undefined : args.length;
    const types = () => args.map((argument) => typeOf(argument, env));
    const catalog = schema === undefined || schema === "pg_catalog";
    const declared = functions.filter(
      (fn) =>
        fn.name === name &&
        fn.identity.schema === (schema ?? defaultNamespace) &&
        count !== undefined &&
        argumentsOf(fn).filter((argument) => argument["mode"] !== "out").length >= count &&
        argumentsOf(fn).filter(
          (argument) => argument["mode"] !== "out" && argument["default"] === undefined,
        ).length <= count,
    );
    const builtinResult = catalog ? builtinCall(name, call, types) : undefined;
    if (builtinResult !== undefined || (catalog && builtinNames.has(name))) {
      // A function of the same name in `public` could be the one called.
      return declared.length === 0 ? builtinResult : undefined;
    }
    if (declared.length > 0) {
      return agreed(declared.map(declaredResult));
    }
    const provided = extensionFunctions(name).flatMap(({ extension, value }) => {
      const found = declaredExtensions.get(extension.name);
      return found !== undefined &&
        (found.schema ?? defaultNamespace) === (schema ?? defaultNamespace) &&
        acceptsExtensionCall(value, count)
        ? [{ schema: found.schema ?? defaultNamespace, value }]
        : [];
    });
    return agreed(
      provided.map(({ schema: where, value }): Typed => {
        if ((typeNames as readonly string[]).includes(value.result) && value.result !== "float") {
          return named(value.result);
        }
        return extensionType(value.result) === undefined
          ? undefined
          : { name: value.result, schema: where };
      }),
    );
  };

  const typeOf = (expression: Expression, env: Environment): Typed => {
    switch (expression._tag) {
      case "NumericLiteral": {
        return numericLiteral(expression.value, false);
      }
      case "BitStringLiteral": {
        // The constant carries no length: PostgreSQL types it `bit` without a modifier.
        return named("bit");
      }
      case "StringLiteral":
      case "NullLiteral": {
        return literal;
      }
      case "BooleanLiteral": {
        return boolean;
      }
      case "TypedLiteral":
      case "CastExpression": {
        if (isRegclass(expression.type)) {
          return undefined;
        }
        const type = toDataType(expression.type);
        return Result.isSuccess(type) ? type.success : undefined;
      }
      case "ColumnReference": {
        return resolved(columnType(expression, env));
      }
      case "ParameterReference": {
        return env.parameters?.[expression.index - 1];
      }
      case "SubscriptExpression": {
        const base = resolved(typeOf(expression.expression, env));
        if (base === undefined) {
          return undefined;
        }
        const slice = expression.subscripts.some((item) => item.kind === "slice");
        if (base.dimensions !== undefined) {
          // A slice keeps the array type; an element is its element type, whatever the depth.
          return slice ? base : withoutDimensions(base);
        }
        if (plain(base, ["point"])) {
          return slice ? undefined : named("double precision");
        }
        if (plain(base, unsubscriptable) || isUserDataType(base)) {
          problem({
            code: "IncompatibleChange",
            message: `cannot subscript type ${base.name} because it does not support subscripting`,
          });
        }
        return undefined;
      }
      case "FieldSelection": {
        const base = resolved(typeOf(expression.expression, env));
        if (base === undefined || !isCompositeDataType(base) || base.dimensions !== undefined) {
          return undefined;
        }
        const declared = types.get(tableKey(relationIdentity(base.schema, base.name)));
        if (declared === undefined) {
          return undefined;
        }
        const attribute = attributesOf(declared).find((item) => item.name === expression.field);
        if (attribute === undefined) {
          problem({
            code: "UndeclaredColumn",
            message: `column ${JSON.stringify(expression.field)} not found in data type ${base.name}`,
          });
          return undefined;
        }
        return attribute.type;
      }
      case "CollateExpression": {
        return resolved(typeOf(expression.expression, env));
      }
      case "UnaryExpression": {
        const { operand } = expression;
        if (operand._tag === "NumericLiteral") {
          return numericLiteral(operand.value, expression.operator === "-");
        }
        const type = typeOf(operand, env);
        return plain(type, numerics) ? bare(type!) : undefined;
      }
      case "BinaryExpression": {
        const { operator } = expression;
        if (comparisons.has(operator)) {
          return boolean;
        }
        const left = typeOf(expression.left, env);
        const right = typeOf(expression.right, env);
        if (operator === "||") {
          // An unknown literal takes the type of a bytea or jsonb operand: the exact operator.
          if (left === literal && plain(right, ["bytea", "jsonb"])) {
            return right;
          }
          if (right === literal && plain(left, ["bytea", "jsonb"])) {
            return left;
          }
          const both = [left, right];
          if (
            both.every(
              (type) => type === literal || plain(type, ["text", "character varying", "character"]),
            )
          ) {
            return text;
          }
          if (
            both.every((type) => plain(type, ["bytea"])) ||
            both.every((type) => plain(type, ["jsonb"]))
          ) {
            return left;
          }
          // `text || anynonarray` and `anynonarray || text` are text too.
          const scalar = (type: Typed) =>
            type !== undefined && type !== literal && type.dimensions === undefined;
          return (plain(left, strings) && scalar(right)) || (scalar(left) && plain(right, strings))
            ? text
            : undefined;
        }
        if (operator === "->" || operator === "#>") {
          return plain(left, ["json", "jsonb"]) ? left : undefined;
        }
        if (operator === "->>") {
          return plain(left, ["json", "jsonb"]) ? text : undefined;
        }
        return arithmetic(operator, left, right);
      }
      case "ConditionalExpression": {
        const types = expression.arguments.map((argument) => typeOf(argument, env));
        if (expression.function === "NULLIF") {
          const [left, right] = types;
          if (left === undefined || right === undefined || left === literal) {
            return left === literal && right === literal ? literal : undefined;
          }
          if (crossEqual.some((names) => plain(left, names) && plain(right, names))) {
            return left;
          }
          const common = right === literal ? left : pairType(left, right);
          if (common === undefined) {
            return undefined;
          }
          if (plain(left, strings)) {
            return left.name === "character" ? undefined : text;
          }
          return same(common, left) ? left : bare(common);
        }
        if (expression.function === "COALESCE") {
          // A `NULL` argument is dropped before the types are resolved.
          return union(
            expression.arguments.flatMap((argument, at) =>
              argument._tag === "NullLiteral" ? [] : [types[at]],
            ),
          );
        }
        return union(types);
      }
      case "CaseExpression": {
        // PostgreSQL resolves the `ELSE` (an implicit `NULL`) first, then the branches in order.
        return union([
          expression.else === undefined ? literal : typeOf(expression.else, env),
          ...expression.branches.map((branch) => typeOf(branch.result, env)),
        ]);
      }
      case "ArrayExpression": {
        const element = union(expression.elements.map((item) => typeOf(item, env)));
        const type = resolved(element);
        return type && arrayOf(type);
      }
      case "RowExpression": {
        // The explicit row constructor is an anonymous record; its cast to a composite type is typed
        // by the cast (ADR 0057 planning decision D1).
        return named("record");
      }
      case "ArraySubquery": {
        const columns = outputColumns(expression.query as unknown as Record_, env);
        const [column] = columns ?? [];
        const type = columns?.length === 1 ? resolved(column![1]) : undefined;
        return type && arrayOf(type);
      }
      case "ScalarSubquery": {
        const columns = outputColumns(expression.query as unknown as Record_, env);
        return columns?.length === 1 ? resolved(columns[0]![1]) : undefined;
      }
      case "FunctionCall": {
        return callResult(expression, env);
      }
      case "SqlValueFunction": {
        const type = valueFunctionTypes[expression.name];
        return type === undefined ? undefined : named(type);
      }
      default: {
        return booleanTags.has(expression._tag) ? boolean : undefined;
      }
    }
  };

  /** The functions of the dialect's function table, aggregates and clock values. */
  const builtinCall = (
    name: string,
    call: Extract<Expression, { _tag: "FunctionCall" }>,
    types: () => readonly Typed[],
  ): Typed => {
    if (call.arguments === "*") {
      return name === "count" ? named("bigint") : undefined;
    }
    if (name === "now") {
      return call.arguments.length === 0 ? named("timestamp with time zone") : undefined;
    }
    if (name === "count") {
      return call.arguments.length === 1 ? named("bigint") : undefined;
    }
    const [first, second] = types();
    const isText = (type: Typed) => type === literal || plain(type, strings);
    switch (name) {
      case "lower":
      case "upper":
      case "btrim":
      case "ltrim":
      case "rtrim":
      case "substr":
      case "substring": {
        return isText(first) ? text : undefined;
      }
      case "length":
      case "char_length": {
        return isText(first) || (name === "length" && plain(first, ["bytea"]))
          ? integer
          : undefined;
      }
      case "sum": {
        return first === undefined || !builtin(first) || first.dimensions !== undefined
          ? undefined
          : first.name === "smallint" || first.name === "integer"
            ? named("bigint")
            : first.name === "bigint" || first.name === "numeric"
              ? named("numeric")
              : plain(first, ["real", "double precision", "interval"])
                ? bare(first)
                : undefined;
      }
      case "avg": {
        return plain(first, integers)
          ? named("numeric")
          : plain(first, ["real", "double precision"])
            ? named("double precision")
            : plain(first, ["numeric", "interval"])
              ? bare(first!)
              : undefined;
      }
      case "min":
      case "max": {
        return plain(first, strings.slice(0, 2))
          ? text
          : plain(first, [...numerics, "interval", ...families.flat()])
            ? bare(first!)
            : first !== undefined && isEnumDataType(first) && first.dimensions === undefined
              ? first
              : undefined;
      }
      case "bool_and":
      case "bool_or":
      case "every": {
        return plain(first, ["boolean"]) ? boolean : undefined;
      }
      case "string_agg": {
        return isText(first) && isText(second)
          ? text
          : plain(first, ["bytea"]) && plain(second, ["bytea"])
            ? first
            : undefined;
      }
      case "array_agg": {
        const type = resolved(first);
        return type !== undefined && (builtin(type) || isEnumDataType(type))
          ? arrayOf(bare(type))
          : undefined;
      }
      default: {
        return undefined;
      }
    }
  };
  const builtinNames: ReadonlySet<string> = new Set([
    "array_agg",
    "avg",
    "bool_and",
    "bool_or",
    "btrim",
    "char_length",
    "count",
    "every",
    "length",
    "lower",
    "ltrim",
    "max",
    "min",
    "now",
    "rtrim",
    "string_agg",
    "substr",
    "substring",
    "sum",
    "upper",
  ]);

  const operandColumns = (operand: Record_, env: Environment): Columns | undefined =>
    outputColumns(operand["_tag"] === "Query" ? operand : { _tag: "Query", body: operand }, env);

  return {
    body: (body, env) => {
      if (body["_tag"] === "CompoundSelect") {
        const left = operandColumns(body["left"] as Record_, env);
        const right = operandColumns(body["right"] as Record_, env);
        return left === undefined || right === undefined || left.length !== right.length
          ? undefined
          : left.map(([name, type], at) => [name, union([type, right[at]![1]])]);
      }
      if (body["_tag"] === "ValuesBody") {
        const rows = body["rows"] as readonly (readonly Expression[])[];
        return rows[0]!.map((_, at) => [
          `column${at + 1}`,
          resolved(union(rows.map((row) => typeOf(row[at]!, env)))),
        ]);
      }
      return undefined;
    },
    column: (item, env) => {
      const expression = item["expression"] as Expression;
      return [
        (item["label"] as string | undefined) ?? figure(expression)[0] ?? "?column?",
        typeOf(expression, env),
      ];
    },
    settle: (columns) => columns.map(([name, type]) => [name, resolved(type)]),
  };
};

/**
 * The result columns of `query` over the structure at the statement (its tables, views, enums,
 * declared and extension functions), named and typed as PostgreSQL does for `CREATE TABLE … AS`.
 * A column is `untyped` when the dialect cannot give its type (ADR 0054 Decision 6.3); the result
 * is `undefined` when the columns themselves are not known: `*` over a function in `FROM`, a
 * `USING` or `NATURAL` join, or a relation the structure does not hold.
 */
export const queryResultTypes = (
  query: Query,
  structure: DatabaseSchema,
  parameters?: readonly (DataType | undefined)[],
): readonly QueryResultColumn[] | undefined => analyseQuery(query, structure, parameters).columns;

/**
 * {@link queryResultTypes} with what PostgreSQL refuses in the expressions it types: a subscript
 * of a type that has none, a field a composite type lacks. `parameters` types `$1`, `$2`, ….
 */
export const analyseQuery = (
  query: Query,
  structure: DatabaseSchema,
  parameters?: readonly (DataType | undefined)[],
): {
  readonly columns: readonly QueryResultColumn[] | undefined;
  readonly problems: readonly ExpressionProblem[];
} => {
  const problems = new Map<string, ExpressionProblem>();
  const rules = resultRules(structure, problems);
  const columns = outputColumns(resolveQuery(query) as unknown as Record_, {
    ctes: new Map(),
    ...(parameters === undefined ? {} : { parameters }),
    relation: modelRelation(structure, rules),
    rules,
  });
  return {
    columns: columns?.map(([name, type]) => ({ name, type: resolved(type) ?? "untyped" })),
    problems: [...problems.values()],
  };
};

/**
 * The `INSERT … SELECT` that fills the table of a `CREATE TABLE … AS` (ADR 0054 Decision 6.4): the
 * query's `WITH` stands before the insert, as in `WITH … INSERT`, and the columns are the table's.
 */
export const createTableInsert = (
  { name, schema }: Pick<CreateTableAs, "name" | "schema">,
  query: Query,
): Insert => {
  const { recursive, with: ctes, ...body } = query;
  return {
    _tag: "Insert",
    name,
    ...(schema === undefined ? {} : { schema }),
    ...(ctes === undefined ? {} : { with: ctes, ...(recursive === true ? { recursive } : {}) }),
    query: body,
  };
};

/** The core `INTO` of a query, taken out: the query without it, and the clause. */
const withoutInto = (
  operand: QueryOperand,
): readonly [operand: QueryOperand, into: IntoClause] | undefined => {
  switch (operand._tag) {
    case "SelectCore": {
      const { into, ...rest } = operand;
      return into === undefined ? undefined : [rest, into];
    }
    case "CompoundSelect": {
      const found = withoutInto(operand.left);
      return found && [{ ...operand, left: found[0] }, found[1]];
    }
    case "Query": {
      const found = withoutInto(operand.body);
      return found && [{ ...operand, body: found[0] as QueryBody }, found[1]];
    }
    default: {
      return undefined;
    }
  }
};

/**
 * The `CREATE TABLE … AS` that a `SELECT … INTO` is, or `undefined` for any other query
 * (ADR 0054 Decision 6).
 */
export const selectIntoTable = ({ query }: QueryStatement): CreateTableAs | undefined => {
  const found = withoutInto(query);
  if (found === undefined) {
    return undefined;
  }
  const [stripped, { name, persistence, schema }] = found;
  return {
    _tag: "CreateTableAs",
    ifNotExists: false,
    name,
    ...(persistence === undefined ? {} : { persistence }),
    query: stripped as Query,
    ...(schema === undefined ? {} : { schema }),
  };
};
