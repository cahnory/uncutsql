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
import { isCompositeDataType, isEnumDataType, isUserDataType, toDataType } from "./data-type.ts";
import type { DataType } from "./data-type.ts";
import { columnType, modelRelation, outputColumns } from "./enum-literals.ts";
import type { Columns, Environment, OutputRules, Record_ } from "./enum-literals.ts";
import { extensionFunctions, extensionType } from "./extensions/catalog.ts";
import { argumentsOf, isProperties } from "./functions.ts";
import { defaultNamespace, relationIdentity } from "./identity.ts";
import {
  commonType,
  functionResult,
  literal,
  nullifResult,
  operatorResult,
} from "./type-resolution.ts";
import type { CallCandidate, Typed } from "./type-resolution.ts";
import { attributesOf } from "./types.ts";
import { resolveQuery } from "./views.ts";

/** A result column's type, or `untyped` when the dialect cannot give it as PostgreSQL does. */
export type QueryResultType = DataType | "untyped";

/** A result column: its name as PostgreSQL gives it, and its type. */
export interface QueryResultColumn {
  readonly name: string;
  readonly type: QueryResultType;
}

const text: DataType = { name: "text" };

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
const dateTimes = ["date", "timestamp without time zone", "timestamp with time zone"];
const families: readonly (readonly string[])[] = [
  dateTimes,
  ["time without time zone", "time with time zone"],
];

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

/** A type of an extension function as `format_type` writes it, or `undefined` when not modelled. */
const extensionTypeOf = (written: string, schema: string): DataType | undefined => {
  const array = written.endsWith("[]");
  const base = array ? written.slice(0, -2) : written;
  const type: DataType | undefined =
    (typeNames as readonly string[]).includes(base) && base !== "float"
      ? ({ name: base } as DataType)
      : extensionType(base) === undefined
        ? undefined
        : { name: base, schema };
  return type && (array ? { ...type, dimensions: 1 } : type);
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

  /** The model's functions named `name` that a call can reach, as candidates of its resolution. */
  const callResult = (
    call: Extract<Expression, { _tag: "FunctionCall" }>,
    env: Environment,
  ): Typed => {
    const { name, schema } = call;
    if (call.arguments === "*" && name !== "count") {
      return undefined;
    }
    const args = call.arguments === "*" ? [] : call.arguments;
    const where = schema ?? defaultNamespace;
    const declared = functions
      .filter((fn) => fn.name === name && fn.identity.schema === where)
      .map((fn): CallCandidate<unknown> => {
        const inputs = argumentsOf(fn).filter(
          (argument) => argument["mode"] !== "out" && argument["mode"] !== "table",
        );
        return {
          defaults: inputs.filter((argument) => argument["default"] !== undefined).length,
          parameters: inputs.map((argument) => {
            const type = argument["type"];
            return argument["mode"] === "variadic" ||
              !isRecord(type) ||
              typeof type["name"] !== "string"
              ? "any"
              : (type as unknown as DataType);
          }),
          result: declaredResult(fn),
          value: fn,
          variadic: inputs.some((argument) => argument["mode"] === "variadic"),
        };
      });
    const provided = extensionFunctions(name).flatMap(({ extension, value }) => {
      const found = declaredExtensions.get(extension.name);
      return found !== undefined && (found.schema ?? defaultNamespace) === where
        ? [
            {
              defaults: value.defaults ?? 0,
              parameters: value.arguments.map((argument) => extensionTypeOf(argument, where)),
              result: extensionTypeOf(value.result, where),
              value,
              variadic: value.variadic === true,
            } satisfies CallCandidate<unknown>,
          ]
        : [];
    });
    return functionResult(
      {
        catalog: schema === undefined || schema === "pg_catalog",
        declared: [...declared, ...provided],
        name,
      },
      args.map((argument) => typeOf(argument, env)),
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
        if (
          operand._tag === "NumericLiteral" &&
          (expression.operator === "+" || expression.operator === "-")
        ) {
          return numericLiteral(operand.value, expression.operator === "-");
        }
        return operatorResult(expression.operator, "none", typeOf(operand, env));
      }
      case "BinaryExpression": {
        const { operator } = expression;
        if (comparisons.has(operator)) {
          return boolean;
        }
        const left = typeOf(expression.left, env);
        const right = typeOf(expression.right, env);
        return operatorResult(operator, left, right);
      }
      case "ConditionalExpression": {
        const types = expression.arguments.map((argument) => typeOf(argument, env));
        if (expression.function === "NULLIF") {
          return nullifResult(types[0], types[1]);
        }
        if (expression.function === "COALESCE") {
          // A `NULL` argument is dropped before the types are resolved.
          return commonType(
            expression.arguments.flatMap((argument, at) =>
              argument._tag === "NullLiteral" ? [] : [types[at]],
            ),
          );
        }
        return commonType(types);
      }
      case "CaseExpression": {
        // PostgreSQL resolves the `ELSE` (an implicit `NULL`) first, then the branches in order.
        return commonType([
          expression.else === undefined ? literal : typeOf(expression.else, env),
          ...expression.branches.map((branch) => typeOf(branch.result, env)),
        ]);
      }
      case "ArrayExpression": {
        const element = commonType(expression.elements.map((item) => typeOf(item, env)));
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

  const operandColumns = (operand: Record_, env: Environment): Columns | undefined =>
    outputColumns(operand["_tag"] === "Query" ? operand : { _tag: "Query", body: operand }, env);

  return {
    body: (body, env) => {
      if (body["_tag"] === "CompoundSelect") {
        const left = operandColumns(body["left"] as Record_, env);
        const right = operandColumns(body["right"] as Record_, env);
        return left === undefined || right === undefined || left.length !== right.length
          ? undefined
          : left.map(([name, type], at) => [name, commonType([type, right[at]![1]])]);
      }
      if (body["_tag"] === "ValuesBody") {
        const rows = body["rows"] as readonly (readonly Expression[])[];
        return rows[0]!.map((_, at) => [
          `column${at + 1}`,
          resolved(commonType(rows.map((row) => typeOf(row[at]!, env)))),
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
