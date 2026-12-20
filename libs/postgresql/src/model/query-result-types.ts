// Query result typing (ADR 0054 Decisions 6.2 and 6.3): the names and types of the result columns
// of a query, as PostgreSQL gives them to the columns of `CREATE TABLE … AS`. The scope (tables,
// views, CTEs, derived tables, joins) is the one the enum literals walk reads (`enum-literals.ts`),
// with these output rules in place of its own.
import { Result } from "effect";

import { extensionObjects, tableKey, textSearchKey } from "@uncutsql/core";
import type {
  DatabaseDomain,
  DatabaseFunction,
  DatabaseOperator,
  DatabaseSchema,
} from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { CreateTableAs } from "../codecs/create-table/types.ts";
import type { Expression } from "../codecs/expression/types.ts";
import type {
  IntoClause,
  Query,
  QueryBody,
  QueryOperand,
  TableFunctionCall,
} from "../codecs/query/types.ts";
import type { Insert, QueryStatement } from "../codecs/session-data.ts";
import { isRegclass, typeNames } from "../codecs/type-name.ts";
import type { CastTypeName } from "../codecs/type-name.ts";
import { builtinFunctions } from "./builtin-catalog.ts";
import {
  dataTypeLabel,
  isCompositeDataType,
  isEnumDataType,
  isUserDataType,
  toDataType,
} from "./data-type.ts";
import type { DataType } from "./data-type.ts";
import { castFunction } from "./declared-casts.ts";
import { throughDomains } from "./domains.ts";
import { columnType, modelRelation, outputColumns } from "./enum-literals.ts";
import type { Columns, Environment, OutputRules, Record_ } from "./enum-literals.ts";
import { extensionByName, extensionFunctions, extensionType } from "./extensions/catalog.ts";
import {
  declaresUnlistedExtension,
  defaultExtension,
  extensionSchema,
} from "./extensions/declarations.ts";
import { argumentsOf, isAggregate, isProperties } from "./functions.ts";
import { defaultNamespace, relationIdentity } from "./identity.ts";
import {
  isOperatorFunction,
  isShellOperator,
  operatorFunctionKey,
  operatorFunctionTypes,
  operatorOperands,
  operatorReference,
  sameTypes,
} from "./operators.ts";
import { rangeConstructors } from "./range-types.ts";
import { specialCall } from "./special-calls.ts";
import { checkIsJson, jsonColumnNames, jsonTableColumns, jsonTags, jsonType } from "./sql-json.ts";
import type { JsonTyping } from "./sql-json.ts";
import { checkIsDocument, xmlColumnNames, xmlTableColumns, xmlTags, xmlType } from "./sql-xml.ts";
import { namedKind, writtenTextSearchName } from "./text-search-uses.ts";
import type { TextSearchNamed } from "./text-search-uses.ts";
import { textSearchSource } from "./text-search.ts";
import {
  castPair,
  castRefusal,
  catalogOutputs,
  commonType,
  functionResult,
  isPolymorphicType,
  literal,
  nullifResult,
  operatorResult,
  resolutionType,
  typeLabel,
  typeNamed,
  withDeclaredCasts,
} from "./type-resolution.ts";
import type {
  ArgumentLabel,
  CallCandidate,
  DeclaredCasts,
  OperatorCandidate,
  Typed,
} from "./type-resolution.ts";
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

/** The operators that compare two rows entry by entry. */
const rowOperators: ReadonlySet<string> = new Set(["<", "<=", "<>", "=", ">", ">="]);

/** The operators PostgreSQL makes of the quantified `LIKE` and `ILIKE`. */
const likeOperators: Readonly<Record<string, string | undefined>> = {
  ILIKE: "~~*",
  LIKE: "~~",
  "NOT ILIKE": "!~~*",
  "NOT LIKE": "!~~",
};

const queryTags: ReadonlySet<string> = new Set(["CompoundSelect", "Query", "SelectCore", "Values"]);

const booleanTags: ReadonlySet<string> = new Set([
  "BetweenExpression",
  "DistinctExpression",
  "ExistsExpression",
  "InExpression",
  "InSubquery",
  "IsExpression",
  "LogicalExpression",
  "NormalizedExpression",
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

/** The types of the SQL value functions, as `format_type` names them. */
const valueFunctionTypes: Readonly<Record<string, string | undefined>> = {
  CURRENT_CATALOG: "name",
  CURRENT_DATE: "date",
  CURRENT_ROLE: "name",
  CURRENT_SCHEMA: "name",
  CURRENT_TIME: "time with time zone",
  CURRENT_TIMESTAMP: "timestamp with time zone",
  CURRENT_USER: "name",
  LOCALTIME: "time without time zone",
  LOCALTIMESTAMP: "timestamp without time zone",
  SESSION_USER: "name",
  SYSTEM_USER: "text",
  USER: "name",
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
    case "GroupingCall": {
      return ["grouping", 2];
    }
    case "SqlValueFunction": {
      return [expression.name.toLowerCase(), 2];
    }
    case "NormalizeCall": {
      return ["normalize", 2];
    }
    case "MergeActionCall": {
      return ["merge_action", 2];
    }
    case "CollateExpression":
    case "SubscriptExpression": {
      return figure(expression.expression);
    }
    case "TreatExpression": {
      // `TREAT(x AS type)` is a call of the function named after the type.
      return [typeColumnName(expression.type), 2];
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
      return ["row", 2];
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
      const lowered = specialCall(expression);
      const written = jsonColumnNames[expression._tag] ?? xmlColumnNames[expression._tag];
      return written !== undefined
        ? [written, 2]
        : lowered === undefined
          ? [undefined, 0]
          : [lowered.name, 2];
    }
  }
};

/** What a declared function returns: its type without modifiers, as a call gives it. */
const declaredResult = (fn: DatabaseFunction, domains?: readonly DatabaseDomain[]): Typed => {
  const { returns } = fn.definition as { readonly returns?: unknown };
  if (!isProperties(returns) || returns["table"] !== undefined) {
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
  const typed = throughDomains(type as unknown as DataType, domains);
  const known = isUserDataType(typed)
    ? true
    : typed.schema === undefined
      ? (typeNames as readonly string[]).includes(typed.name) ||
        // The result of a declared aggregate is polymorphic as PostgreSQL resolves it (PGO-07-2).
        (isAggregate(fn) && isPolymorphicType(typed.name))
      : extensionType(typed.name) !== undefined;
  // A result `character` is a bare `bpchar`, which a model type cannot write.
  return known && typed.name !== "character" ? bare(typed) : undefined;
};

/** What PostgreSQL refuses in an expression when it types it (ADR 0057 Settled question 2). */
export interface ExpressionProblem {
  readonly code:
    | "AmbiguousFunctionCall"
    | "IncompatibleChange"
    | "UndeclaredColumn"
    | "UndeclaredFunction"
    | "UndeclaredOperator"
    | "UndeclaredTextSearchConfiguration"
    | "UndeclaredTextSearchDictionary";
  readonly message: string;
}

/** The built-in types without a subscript handler: `cannot subscript type …` (42804). */
/** The element types of the types that subscript without being arrays (`typsubscript`). */
const subscripted: Readonly<Record<string, DataType>> = {
  box: named("point"),
  int2vector: named("smallint"),
  line: named("double precision"),
  lseg: named("point"),
  name: named('"char"'),
  oidvector: named("oid"),
  point: named("double precision"),
};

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

/**
 * The casts the structure declares and those of its declared catalog extensions, by context (ADR
 * 0073 Decision 5.2): what the typing adds to the built-in cast table. `undefined` when there are none.
 */
export const declaredCastsOf = (structure: DatabaseSchema): DeclaredCasts | undefined => {
  const explicit = new Set<string>();
  const assignment = new Set<string>();
  const implicit = new Set<string>();
  const functions = new Set<string>();
  const add = (
    source: DataType | undefined,
    target: DataType | undefined,
    context: string | undefined,
    runs: boolean,
  ) => {
    if (source === undefined || target === undefined) {
      return;
    }
    const pair = castPair(resolutionType(source), resolutionType(target));
    explicit.add(pair);
    if (context === "assignment" || context === "implicit") {
      assignment.add(pair);
    }
    if (context === "implicit") {
      implicit.add(pair);
    }
    if (runs) {
      functions.add(pair);
    }
  };
  for (const cast of structure.casts ?? []) {
    const context = cast.definition["postgresql:context"];
    add(
      cast.source as unknown as DataType,
      cast.target as unknown as DataType,
      typeof context === "string" ? context : undefined,
      castFunction(cast) !== undefined,
    );
  }
  for (const found of extensionObjects(structure)) {
    if (found.name === defaultExtension.name) {
      continue;
    }
    const schema = extensionSchema(found);
    for (const cast of extensionByName(found.name)?.casts ?? []) {
      add(
        extensionTypeOf(cast.source, schema),
        extensionTypeOf(cast.target, schema),
        cast.context,
        cast.method === "function",
      );
    }
  }
  return explicit.size === 0 ? undefined : { assignment, explicit, functions, implicit };
};

const resultRules = (
  structure: DatabaseSchema,
  problems: Map<string, ExpressionProblem>,
): OutputRules => {
  const types = new Map((structure.types ?? []).map((type) => [tableKey(type.identity), type]));
  const problem = (found: ExpressionProblem) => {
    problems.set(found.message, found);
  };
  const functions = [
    ...(structure.externals?.functions ?? []),
    ...(structure.functions ?? []),
    ...rangeConstructors(structure.types ?? []),
  ];
  // `plpgsql`, present in every database, provides no type, function or operator.
  const declaredExtensions = new Map(
    extensionObjects(structure)
      .filter((extension) => extension.name !== defaultExtension.name)
      .map((extension) => [extension.name, extension]),
  );

  /**
   * The type of `field` of a composite type: `null` when the type has no such field, `undefined`
   * when `base` is not composite or its fields are not known.
   */
  const fieldOf = (
    base: DataType,
    field: string,
    env: Environment,
  ): { readonly type: Typed } | null | undefined => {
    const fields = fieldsOf(base, env);
    const found = fields?.find(([name]) => name === field);
    return fields === undefined ? undefined : found === undefined ? null : { type: found[1] };
  };

  /** The fields of a composite type, a table's or a view's row type included. */
  const fieldsOf = (base: DataType, env: Environment): Columns | undefined => {
    if (!isCompositeDataType(base) || base.dimensions !== undefined) {
      return undefined;
    }
    const declared = types.get(tableKey(relationIdentity(base.schema, base.name)));
    if (declared !== undefined) {
      return attributesOf(declared).map((item) => [item.name, item.type] as const);
    }
    return base.schema === undefined ? undefined : env.relation(base.schema, base.name);
  };

  /** The model's functions named `name` that a call can reach, as candidates of its resolution. */
  const callResult = (
    call: Extract<Expression, { _tag: "FunctionCall" }>,
    env: Environment,
  ): Typed => {
    const { name, schema } = call;
    // `f(*)` is a call of `count` or of a declared aggregate declared with `(*)`.
    if (
      call.arguments === "*" &&
      name !== "count" &&
      !functions.some((fn) => isAggregate(fn) && fn.name === name)
    ) {
      return undefined;
    }
    // The aggregated arguments of an ordered-set aggregate follow its direct ones.
    const written = [
      ...(call.arguments === "*" ? [] : call.arguments),
      ...(call.withinGroup?.map((term) => term.expression) ?? []),
    ];
    // `name => value` and `VARIADIC value` label their argument; the value is what is typed.
    const labels = written.map((argument): ArgumentLabel =>
      argument._tag === "CallArgument"
        ? {
            ...(argument.name === undefined ? {} : { name: argument.name }),
            ...(argument.variadic === true ? { variadic: true } : {}),
          }
        : {},
    );
    const args = written.map((argument) =>
      argument._tag === "CallArgument" ? argument.value : argument,
    );
    const where = schema ?? defaultNamespace;
    const declared = functions
      .filter((fn) => fn.name === name && fn.identity.schema === where)
      .map((fn): CallCandidate<unknown> => {
        // An external function declares its input types only, as its signature.
        const written = argumentsOf(fn);
        const inputs = (
          written.length === 0 && fn.signature.length > 0
            ? fn.signature.map((type) => ({ type }) as Record<string, unknown>)
            : written
        ).filter((argument) => argument["mode"] !== "out" && argument["mode"] !== "table");
        return {
          defaults: inputs.filter((argument) => argument["default"] !== undefined).length,
          names: inputs.map((argument) =>
            typeof argument["name"] === "string" ? argument["name"] : undefined,
          ),
          parameters: inputs.map((argument) => {
            const type = argument["type"];
            return argument["mode"] === "variadic" ||
              !isRecord(type) ||
              typeof type["name"] !== "string"
              ? "any"
              : throughDomains(type as unknown as DataType, structure.domains);
          }),
          result: declaredResult(fn, structure.domains),
          value: fn,
          variadic: inputs.some((argument) => argument["mode"] === "variadic"),
        };
      });
    const provided = extensionFunctions(name).flatMap(({ extension, value }) => {
      const found = declaredExtensions.get(extension.name);
      return found !== undefined && extensionSchema(found) === where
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
    // A single argument of composite type selects the field of that name first (`a(c)` is `(c).a`).
    const first =
      args.length === 1 &&
      schema === undefined &&
      call.withinGroup === undefined &&
      call.over === undefined &&
      call.window === undefined
        ? typeOf(args[0]!, env)
        : undefined;
    const field = first === undefined ? undefined : fieldOf(resolved(first)!, name, env);
    if (field !== undefined && field !== null && written[0]!._tag !== "CallArgument") {
      return field.type;
    }
    // `a(value)` of a known, non-composite type, with no function or type `a`, is neither a field
    // selection nor a call nor a cast.
    if (
      first !== undefined &&
      first !== literal &&
      (field === undefined || field === null) &&
      written[0]!._tag !== "CallArgument" &&
      !builtinFunctions().some((fn) => fn.name === name) &&
      !functions.some((fn) => fn.name === name) &&
      extensionFunctions(name).length === 0 &&
      typeNamed(name) === undefined
    ) {
      problem({
        code: "UndeclaredFunction",
        message: `function ${name}(${typeLabel(first)}) does not exist`,
      });
    }
    const types = args.map((argument) => typeOf(argument, env));
    const result = functionResult(
      {
        catalog: schema === undefined || schema === "pg_catalog",
        declared: [...declared, ...provided],
        // A call with `OVER` is a window function or an aggregate; one without is not a window function.
        kinds:
          call.over !== undefined || call.window !== undefined
            ? ["aggregate", "window"]
            : ["aggregate", "function"],
        name,
        // The model qualifies a declared function with `public`, which the call did not write.
        ...(schema === undefined || schema === defaultNamespace ? {} : { schema }),
      },
      types,
      problem,
      labels,
      (parameters) => {
        if (parameters.length !== args.length) {
          return;
        }
        args.forEach((argument, at) => {
          const kind = namedKind({ name: parameters[at] });
          if (kind !== undefined && argument._tag === "StringLiteral") {
            checkTextSearchName(kind, argument.value);
          }
        });
      },
    );
    // `type(value)`, when no function of that name matches, casts.
    return (
      result ??
      (args.length === 1 &&
      written[0]!._tag !== "CallArgument" &&
      (schema === undefined || schema === "pg_catalog")
        ? typeNamed(name)
        : undefined)
    );
  };

  // An unlisted extension may define operators the model does not hold (ADR 0073 Decision 15.1).
  const operatorProblem = declaresUnlistedExtension([...declaredExtensions.values()])
    ? undefined
    : problem;

  /**
   * A string constant that PostgreSQL reads as the name of a configuration or a dictionary (cast to
   * `regconfig` or `regdictionary`, or passed where a call takes one; ADR 0073 Decision 7.5): the
   * object must exist, among the built-in, declared and catalog-extension ones. A number and a
   * name of another catalog are not read, and a schema that does not exist is the same refusal; an unlisted extension may provide any.
   */
  const checkTextSearchName = (kind: TextSearchNamed, text: string): void => {
    const written = writtenTextSearchName(text);
    if (written === undefined || declaresUnlistedExtension([...declaredExtensions.values()])) {
      return;
    }
    const scope = {
      extensions: [...declaredExtensions.values()],
      objects: new Map(
        (structure.textSearch ?? []).map((item) => [textSearchKey(item), item] as const),
      ),
    };
    if (textSearchSource(kind, written, scope) === undefined) {
      problem({
        code:
          kind === "configuration"
            ? "UndeclaredTextSearchConfiguration"
            : "UndeclaredTextSearchDictionary",
        message: `text search ${kind} "${written.schema === undefined ? "" : `${written.schema}.`}${written.name}" does not exist`,
      });
    }
  };

  /** The result of the function `operator` runs, as a resolution type; `undefined` when unknown. */
  const operatorFunctionResult = (operator: DatabaseOperator): string | undefined => {
    const ref = operatorReference(operator, operatorFunctionKey);
    if (ref === undefined) {
      return undefined;
    }
    const wanted = operatorFunctionTypes(operator, operatorFunctionKey);
    if (ref.schema === "pg_catalog") {
      const builtin = builtinFunctions().find(
        (fn) =>
          fn.name === ref.name && fn.kind === "function" && sameTypes(fn.argumentTypes, wanted),
      );
      if (builtin !== undefined) {
        return builtin.result;
      }
    }
    const provided = extensionFunctions(ref.name).find(({ extension, value }) => {
      const found = declaredExtensions.get(extension.name);
      return (
        found !== undefined &&
        extensionSchema(found) === ref.schema &&
        sameTypes(value.arguments, wanted)
      );
    });
    if (provided !== undefined) {
      const type = extensionTypeOf(provided.value.result, ref.schema);
      return type === undefined ? undefined : resolutionType(type);
    }
    const declared = functions.find((fn) => isOperatorFunction(fn, ref, wanted));
    const result = declared === undefined ? undefined : declaredResult(declared, structure.domains);
    return result === undefined ? undefined : resolutionType(result);
  };

  /** The operators of `schema` named `name` the model holds, declared or an extension's, as candidates. */
  const operatorCandidates = (schema: string, name: string): readonly OperatorCandidate[] => [
    ...(structure.operators ?? [])
      .filter((operator) => operator.identity.schema === schema && operator.identity.name === name)
      .map((operator): OperatorCandidate => {
        const { left, right } = operatorOperands(operator);
        return {
          params: left === undefined ? [right] : [left, right],
          result: operatorFunctionResult(operator),
          ...(isShellOperator(operator) ? { shell: true as const } : {}),
        };
      }),
    ...[...declaredExtensions.values()].flatMap((found) =>
      extensionSchema(found) === schema
        ? (extensionByName(found.name)?.operators ?? [])
            .filter((operator) => operator.name === name)
            .map((operator): OperatorCandidate => {
              const operand = (written: string): string => {
                const type = extensionTypeOf(written, schema);
                return type === undefined ? "any" : resolutionType(type);
              };
              const result = extensionTypeOf(operator.result, schema);
              return {
                params:
                  operator.left === null
                    ? [operand(operator.right)]
                    : [operand(operator.left), operand(operator.right)],
                result: result === undefined ? undefined : resolutionType(result),
              };
            })
        : [],
    ),
  ];

  /**
   * What an operator call is. An unqualified operator is searched in `pg_catalog` and then in the
   * default schema; `OPERATOR(schema.op)` in that schema alone (ADR 0073 Decision 3.3).
   */
  const operatorType = (
    use: { readonly explicit?: true; readonly operator: string; readonly schema?: string },
    left: Typed | "none",
    right: Typed,
  ): Typed =>
    operatorResult(use.operator, left, right, operatorProblem, {
      catalog: use.schema === undefined || use.schema === "pg_catalog",
      declared:
        use.schema === "pg_catalog"
          ? []
          : operatorCandidates(use.schema ?? defaultNamespace, use.operator),
      ...(use.schema === undefined ? {} : { schema: use.schema }),
    });

  /**
   * The types of the operands of a comparison. Two row constructors have as many entries each, and
   * a row constructor compared with a subquery has as many columns as entries (the subquery is
   * then a row, not a scalar).
   */
  const compared = (
    left: Expression,
    right: Expression,
    env: Environment,
    rows: boolean,
  ): readonly [Typed, Typed] => {
    if (rows && left._tag === "RowExpression" && right._tag === "RowExpression") {
      if (left.elements.length !== right.elements.length) {
        problem({
          code: "IncompatibleChange",
          message: "unequal number of entries in row expressions",
        });
      }
    }
    const operand = (side: Expression, other: Expression): Typed => {
      if (rows && side._tag === "ScalarSubquery" && other._tag === "RowExpression") {
        const columns = outputColumns(side.query as unknown as Record_, env);
        if (columns !== undefined && columns.length !== other.elements.length) {
          problem({
            code: "IncompatibleChange",
            message: `subquery has too ${columns.length > other.elements.length ? "many" : "few"} columns`,
          });
        }
        return undefined;
      }
      return typeOf(side, env);
    };
    return [operand(left, right), operand(right, left)];
  };

  /**
   * The checks of `x IN (query)` and `x op ANY | SOME | ALL (array | query)`: the right side has
   * the shape the operator needs, and the operator resolves over the element type and yields
   * boolean.
   */
  const quantifiedTypes = (
    expression: Extract<
      Expression,
      { _tag: "InSubquery" | "QuantifiedComparison" | "QuantifiedSubquery" }
    >,
    env: Environment,
  ): void => {
    const left = typeOf(expression.expression, env);
    const row = expression.expression;
    const width = row._tag === "RowExpression" ? row.elements.length : 1;
    let element: Typed;
    if (expression._tag === "QuantifiedComparison") {
      const array = typeOf(expression.array, env);
      if (array !== undefined && array !== literal) {
        if (array.dimensions !== undefined) {
          element = withoutDimensions(array);
        } else if (!isUserDataType(array)) {
          problem({
            code: "IncompatibleChange",
            message: "op ANY/ALL (array) requires array on right side",
          });
        }
      }
    } else {
      const columns = outputColumns(expression.query as unknown as Record_, env);
      if (columns !== undefined && columns.length !== width) {
        problem({
          code: "IncompatibleChange",
          message: `subquery has too ${columns.length > width ? "many" : "few"} columns`,
        });
      } else if (columns?.length === 1) {
        element = resolved(columns[0]![1]);
      }
    }
    if (element === undefined || width !== 1) {
      return;
    }
    const written = expression._tag === "InSubquery" ? "=" : expression.operator;
    const use =
      expression._tag === "InSubquery"
        ? { operator: written }
        : {
            ...(expression.explicit === undefined ? {} : { explicit: true as const }),
            operator: likeOperators[written] ?? written,
            ...(expression.schema === undefined ? {} : { schema: expression.schema }),
          };
    const result = resolved(operatorType(use, left, element));
    if (result !== undefined && !plain(result, ["boolean"])) {
      problem({
        code: "IncompatibleChange",
        message: "op ANY/ALL (array) requires operator to yield boolean",
      });
    }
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
        const named = namedKind(expression.type);
        if (named !== undefined) {
          const operand =
            expression._tag === "TypedLiteral" ? expression.value : expression.expression;
          if (typeof operand === "string") {
            checkTextSearchName(named, operand);
          } else if (operand._tag === "StringLiteral") {
            checkTextSearchName(named, operand.value);
          }
        }
        const type = toDataType(expression.type);
        if (!Result.isSuccess(type)) {
          return undefined;
        }
        if (expression._tag === "CastExpression") {
          const refusal = castRefusal(typeOf(expression.expression, env), type.success);
          if (refusal !== undefined) {
            problem(refusal);
          }
        }
        return type.success;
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
        const element = Object.keys(subscripted).find((name) => plain(base, [name]));
        if (element !== undefined) {
          return slice ? undefined : subscripted[element];
        }
        if (plain(base, ["jsonb"])) {
          return slice ? undefined : base;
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
        const { expression: operand } = expression;
        if (operand._tag === "FunctionCall" && operand.arguments !== "*") {
          // A catalog function with output parameters returns them as the fields of a record.
          const output =
            operand.schema === undefined || operand.schema === "pg_catalog"
              ? catalogOutputs(operand.name, operand.arguments.length)
              : undefined;
          const found = output?.find(([name]) => name === expression.field);
          if (found !== undefined) {
            return found[1];
          }
        }
        const base = resolved(typeOf(expression.expression, env));
        const found = base === undefined ? undefined : fieldOf(base, expression.field, env);
        if (found === null) {
          problem({
            code: "UndeclaredColumn",
            message: `column ${JSON.stringify(expression.field)} not found in data type ${base!.name}`,
          });
          return undefined;
        }
        return found?.type;
      }
      case "WholeRowReference": {
        // The row type of the table the name stands for in the innermost level that has it.
        for (const level of env.levels ?? []) {
          const entries = level.filter(
            (entry) =>
              entry.name === expression.table &&
              (expression.schema === undefined || entry.schema === expression.schema),
          );
          if (entries.length > 0) {
            return entries.length === 1 ? entries[0]!.row : undefined;
          }
        }
        return undefined;
      }
      case "TreatExpression": {
        // A call of the function named after the type, which has no modifiers or dimensions: it
        // resolves as the explicit cast does.
        const type =
          isRegclass(expression.type) || expression.type.dimensions !== undefined
            ? undefined
            : toDataType(expression.type);
        if (type === undefined || !Result.isSuccess(type)) {
          return undefined;
        }
        const target = bare(type.success);
        const from = typeOf(expression.expression, env);
        const refusal = castRefusal(from, target);
        if (refusal !== undefined) {
          problem(refusal);
        }
        // An operand of the type itself is returned as it is, modifiers included.
        return from !== undefined &&
          from !== literal &&
          dataTypeLabel(bare(from)) === dataTypeLabel(target)
          ? from
          : target;
      }
      case "CollateExpression": {
        return resolved(typeOf(expression.expression, env));
      }
      case "UnaryExpression": {
        const { operand } = expression;
        if (
          operand._tag === "NumericLiteral" &&
          expression.explicit === undefined &&
          (expression.operator === "+" || expression.operator === "-")
        ) {
          return numericLiteral(operand.value, expression.operator === "-");
        }
        return operatorType(expression, "none", typeOf(operand, env));
      }
      case "BinaryExpression": {
        const { operator } = expression;
        const [left, right] = compared(
          expression.left,
          expression.right,
          env,
          expression.explicit === undefined && rowOperators.has(operator),
        );
        const result = operatorType(expression, left, right);
        return comparisons.has(operator) && expression.schema === undefined ? boolean : result;
      }
      case "ConditionalExpression": {
        const types = expression.arguments.map((argument) => typeOf(argument, env));
        if (expression.function === "NULLIF") {
          return nullifResult(types[0], types[1], {
            catalog: true,
            declared: operatorCandidates(defaultNamespace, "="),
          });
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
        if (columns !== undefined && columns.length > 1) {
          problem({
            code: "IncompatibleChange",
            message: "subquery must return only one column",
          });
        }
        return columns?.length === 1 ? resolved(columns[0]![1]) : undefined;
      }
      case "DistinctExpression": {
        compared(expression.left, expression.right, env, true);
        return boolean;
      }
      case "InSubquery":
      case "QuantifiedComparison":
      case "QuantifiedSubquery": {
        quantifiedTypes(expression, env);
        return boolean;
      }
      case "FunctionCall": {
        return callResult(expression, env);
      }
      case "NormalizeCall": {
        // `normalize(text [, text])`: the form is a key word, passed as its text.
        return callResult(
          {
            _tag: "FunctionCall",
            arguments: [
              expression.expression,
              ...(expression.form === undefined
                ? []
                : [{ _tag: "StringLiteral", value: expression.form } as const]),
            ],
            name: "normalize",
          },
          env,
        );
      }
      case "SqlValueFunction": {
        const type = valueFunctionTypes[expression.name];
        // A precision is a type modifier, at most 6 (PostgreSQL warns and reduces it).
        return type === undefined
          ? undefined
          : expression.precision === undefined
            ? named(type)
            : ({ modifiers: [Math.min(expression.precision, 6)], name: type } as DataType);
      }
      case "GroupingCall": {
        return named("integer");
      }
      case "IsJsonExpression": {
        checkIsJson(typeOf(expression.expression, env), problem);
        return boolean;
      }
      case "IsDocumentExpression": {
        checkIsDocument(expression.expression, jsonTyping(env));
        return boolean;
      }
      default: {
        if (jsonTags.has(expression._tag)) {
          return jsonType(expression, jsonTyping(env));
        }
        if (xmlTags.has(expression._tag)) {
          return xmlType(expression, jsonTyping(env));
        }
        // The special-syntax forms are calls of the catalog function PostgreSQL makes of them, in
        // `pg_catalog` whatever the schemas on the path.
        const lowered = specialCall(expression);
        if (lowered === undefined && booleanTags.has(expression._tag)) {
          // The operands of a boolean form are typed for what PostgreSQL refuses in them; the
          // forms with a subquery or a pattern of their own keep their own checks.
          for (const operand of Object.values(expression as unknown as Record_)) {
            for (const item of Array.isArray(operand) ? operand : [operand]) {
              if (
                isRecord(item) &&
                typeof item["_tag"] === "string" &&
                !queryTags.has(item["_tag"])
              ) {
                typeOf(item as unknown as Expression, env);
              }
            }
          }
        }
        return lowered === undefined
          ? booleanTags.has(expression._tag)
            ? boolean
            : undefined
          : callResult({ _tag: "FunctionCall", ...lowered, schema: "pg_catalog" }, env);
      }
    }
  };

  /** What the typing of an expression lends to the SQL/JSON forms. */
  const jsonTyping = (env: Environment): JsonTyping => ({
    columns: (query) => outputColumns(query as unknown as Record_, env)?.map(([, type]) => type),
    problem,
    typeOf: (inner) => typeOf(inner, env),
  });

  const operandColumns = (operand: Record_, env: Environment): Columns | undefined =>
    outputColumns(operand["_tag"] === "Query" ? operand : { _tag: "Query", body: operand }, env);

  /** The columns of a function in `FROM`: those of its definition list or of its outputs. */
  const functionColumns = (
    { call, definitions }: TableFunctionCall,
    env: Environment,
    alone: boolean,
    alias: string | undefined,
  ): Columns | undefined => {
    if (definitions !== undefined) {
      const columns = definitions.map(({ name, type }) => {
        const found = toDataType(type);
        return Result.isSuccess(found) ? ([name, found.success] as const) : undefined;
      });
      return columns.every((column) => column !== undefined) ? columns : undefined;
    }
    const count = call.arguments === "*" ? 0 : call.arguments.length;
    const where = call.schema ?? defaultNamespace;
    const declared = functions.filter(
      (fn) => fn.name === call.name && fn.identity.schema === where,
    );
    // The name of a scalar function's column: the alias of a lone function, else the function's.
    const scalar = (type: Typed): Columns | undefined =>
      type === undefined ? undefined : [[alone && alias !== undefined ? alias : call.name, type]];
    if (declared.length > 0) {
      const [fn] = declared;
      if (declared.length !== 1 || fn === undefined) {
        return undefined;
      }
      const { returns } = fn.definition as { readonly returns?: unknown };
      if (!isProperties(returns)) {
        return undefined;
      }
      const table = returns["table"];
      const outputs = argumentsOf(fn).filter(
        (argument) => argument["mode"] === "out" || argument["mode"] === "inout",
      );
      const listed = Array.isArray(table) ? (table as readonly unknown[]) : outputs;
      if (listed.length > 0) {
        const columns = listed.map((column) =>
          isRecord(column) && typeof column["name"] === "string" && isRecord(column["type"])
            ? ([column["name"], column["type"] as unknown as DataType] as const)
            : undefined,
        );
        return columns.every((column) => column !== undefined) ? columns : undefined;
      }
      const type = returns["type"];
      return isRecord(type) && typeof type["name"] === "string"
        ? scalar(
            (typeNames as readonly string[]).includes(type["name"]) || isEnumDataType(type as never)
              ? bare(type as unknown as DataType)
              : undefined,
          )
        : undefined;
    }
    const outputs =
      call.schema === undefined || call.schema === "pg_catalog"
        ? catalogOutputs(call.name, count)
        : undefined;
    if (outputs !== undefined) {
      return outputs.length === 1 ? [outputs[0]!] : outputs;
    }
    return scalar(resolved(callResult(call, env)));
  };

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
    expansion: (item, env) => {
      const base = resolved(typeOf(item["expression"] as Expression, env));
      const fields = base === undefined ? undefined : fieldsOf(base, env);
      return fields?.map(([name, type]) => [name, type]);
    },
    jsonTable: (item, env) =>
      jsonTableColumns(item, jsonTyping(env)).map(([name, type]) => [name, type]),
    settle: (columns) => columns.map(([name, type]) => [name, resolved(type)]),
    tableFunction: (item, env) => {
      const parts = item.functions.map((one) =>
        functionColumns(one, env, item.functions.length === 1, item.alias),
      );
      return parts.some((part) => part === undefined)
        ? undefined
        : [
            ...parts.flatMap((part) => part!),
            ...(item.ordinality ? [["ordinality", named("bigint")] as const] : []),
          ];
    },
    xmlTable: (item, env) =>
      xmlTableColumns(item, jsonTyping(env)).map(([name, type]) => [name, type]),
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

/** A relation that stands outside a query: the arguments of a routine, or the rows of a rule. */
export interface OuterRelation {
  readonly columns: Columns;
  readonly name: string;
}

/**
 * {@link queryResultTypes} with what PostgreSQL refuses in the expressions it types: a subscript
 * of a type that has none, a field a composite type lacks. `parameters` types `$1`, `$2`, ….
 * `outer` is a relation that stands outside the query, as the arguments of a routine stand outside
 * the statements of its body: its columns are read by name, or qualified by `name`, after the
 * columns of the query.
 */
export const analyseQuery = (
  query: Query,
  structure: DatabaseSchema,
  parameters?: readonly (DataType | undefined)[],
  outer?: OuterRelation | readonly OuterRelation[],
): {
  readonly columns: readonly QueryResultColumn[] | undefined;
  readonly problems: readonly ExpressionProblem[];
} => {
  const problems = new Map<string, ExpressionProblem>();
  const rules = resultRules(structure, problems);
  const columns = withDeclaredCasts(declaredCastsOf(structure), () =>
    outputColumns(resolveQuery(query) as unknown as Record_, {
      ctes: new Map(),
      ...(outer === undefined ? {} : { levels: [Array.isArray(outer) ? outer : [outer]] }),
      ...(parameters === undefined ? {} : { parameters }),
      relation: modelRelation(structure, rules),
      rules,
    }),
  );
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
