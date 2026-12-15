// What PostgreSQL makes of the SQL/JSON forms when it types them (ADR 0057 Decision 9.2, parse_expr.c
// `transformJson*`): the type of each form, and the refusals in its words. A type the dialect does
// not know is never refused.
import { Result } from "effect";

import type {
  Expression,
  JsonBehavior,
  JsonFormat,
  JsonReturning,
  JsonValue,
} from "../codecs/expression/types.ts";
import type { JsonTable, JsonTableColumn, Query } from "../codecs/query/types.ts";
import { isRegclass } from "../codecs/type-name.ts";
import type { TypeName } from "../codecs/type-name.ts";
import { builtinAggregateNames, builtinSetReturningNames } from "./builtin-functions.ts";
import { toDataType } from "./data-type.ts";
import type { DataType } from "./data-type.ts";
import { jsonTableLeaves } from "./json-table.ts";
import { castIsFunction, castRefusal, textual, typeLabel } from "./type-resolution.ts";
import type { Typed } from "./type-resolution.ts";

/** What the typing of an expression lends to the SQL/JSON forms. */
export interface JsonTyping {
  /** The types of the columns of a subquery, or `undefined` when they are not known. */
  readonly columns: (query: Query) => readonly Typed[] | undefined;
  readonly problem: (found: {
    readonly code: "IncompatibleChange";
    readonly message: string;
  }) => void;
  readonly typeOf: (expression: Expression) => Typed;
}

const named = (name: string): DataType => ({ name }) as DataType;
const json = named("json");

const isBytea = (type: Typed): boolean => type?.name === "bytea" && type.dimensions === undefined;

/** The tags of the SQL/JSON nodes that have a type of their own. */
export const jsonTags: ReadonlySet<string> = new Set([
  "JsonArrayAggCall",
  "JsonArrayCall",
  "JsonArraySubquery",
  "JsonExistsCall",
  "JsonObjectAggCall",
  "JsonObjectCall",
  "JsonParseCall",
  "JsonQueryCall",
  "JsonScalarCall",
  "JsonSerializeCall",
  "JsonValueCall",
]);

/** The column name PostgreSQL gives a SQL/JSON call (`FigureColname`), by node tag. */
export const jsonColumnNames: Readonly<Record<string, string | undefined>> = {
  JsonArrayAggCall: "json_arrayagg",
  JsonArrayCall: "json_array",
  JsonArraySubquery: "json_array",
  JsonExistsCall: "json_exists",
  JsonObjectAggCall: "json_objectagg",
  JsonObjectCall: "json_object",
  JsonParseCall: "json",
  JsonQueryCall: "json_query",
  JsonScalarCall: "json_scalar",
  JsonSerializeCall: "json_serialize",
  JsonValueCall: "json_value",
};

/** Whether a column of the row appears anywhere under `value`. */
const holdsColumn = (value: unknown): boolean => {
  if (Array.isArray(value)) {
    return value.some(holdsColumn);
  }
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const { _tag: tag } = value as { readonly _tag?: unknown };
  return (
    tag === "ColumnReference" ||
    tag === "WholeRowReference" ||
    Object.values(value).some(holdsColumn)
  );
};

/** The nodes PostgreSQL lowers to a `Const`, an `OpExpr` or a `FuncExpr` whatever their operands. */
const plainTags: ReadonlySet<string> = new Set([
  "AtLocal",
  "AtTimeZone",
  "BinaryExpression",
  "BitStringLiteral",
  "BooleanLiteral",
  "CollationFor",
  "ExtractCall",
  "NormalizeCall",
  "NormalizedExpression",
  "NullLiteral",
  "NumericLiteral",
  "OverlapsExpression",
  "OverlayCall",
  "PatternExpression",
  "PositionCall",
  "StringLiteral",
  "SubstringCall",
  "TrimCall",
  "TypedLiteral",
  "UnaryExpression",
]);

/** The behaviors a function takes (`transformJsonBehavior`). */
const allowedBehaviors = {
  JsonExistsCall: ["ERROR", "FALSE", "TRUE", "UNKNOWN"],
  JsonQueryCall: ["DEFAULT", "EMPTY ARRAY", "EMPTY OBJECT", "ERROR", "NULL"],
  JsonTable: ["EMPTY ARRAY", "ERROR"],
  JsonValueCall: ["DEFAULT", "ERROR", "NULL"],
} as const;

/** The checks the SQL/JSON forms share, over the typing of the expression they are part of. */
const jsonChecks = (typing: JsonTyping) => {
  const { problem, typeOf } = typing;
  const refuse = (message: string) => problem({ code: "IncompatibleChange", message });

  const returned = (returning: JsonReturning | undefined): Typed => {
    if (returning === undefined) {
      return undefined;
    }
    const type = toDataType(returning.type);
    return Result.isSuccess(type) ? type.success : undefined;
  };

  /** The encoding of an output or an input: only `bytea` has one, and only UTF8 is supported. */
  const encodingOf = (format: JsonFormat | undefined, type: Typed, output: boolean) => {
    const { encoding } = format ?? {};
    if (encoding === undefined) {
      return;
    }
    if (textual(type, true) !== undefined && !isBytea(type)) {
      refuse(
        output
          ? "cannot set JSON encoding for non-bytea output types"
          : "JSON ENCODING clause is only allowed for bytea input type",
      );
    } else if (encoding !== "UTF8" && output) {
      refuse("unsupported JSON encoding");
    }
  };

  /** A value of a constructor or a query function: its format against its type. */
  const checkValue = (value: JsonValue, implicit = false): Typed => {
    const type = typeOf(value.expression);
    encodingOf(value.format, type, false);
    if ((value.format !== undefined || implicit) && textual(type, true) === false) {
      refuse(
        `cannot use non-string types with ${value.format === undefined ? "implicit" : "explicit"} FORMAT JSON clause`,
      );
    }
    return type;
  };

  /** The `RETURNING` of a constructor: the document is cast to it. */
  const checkConstructed = (returning: JsonReturning | undefined): Typed => {
    const target = returned(returning);
    if (returning !== undefined) {
      // A `bytea` is the document's encoding, which no cast of the catalog says.
      const refusal =
        target === undefined || isBytea(target) ? undefined : castRefusal(json, target);
      if (refusal === undefined) {
        encodingOf(returning.format, target, true);
      } else {
        refuse(refusal.message);
      }
    }
    return target ?? json;
  };

  /**
   * Whether the top node of a `DEFAULT` is one PostgreSQL lowers to a `Const`, a non-aggregate
   * `FuncExpr` or an `OpExpr` (`transformJsonBehavior`).
   */
  const behaviorNode = (value: Expression): boolean => {
    switch (value._tag) {
      case "CastExpression": {
        if (value.expression._tag === "StringLiteral" || value.expression._tag === "NullLiteral") {
          return true;
        }
        const target = isRegclass(value.type) ? undefined : toDataType(value.type);
        const source = typeOf(value.expression);
        if (target === undefined || !Result.isSuccess(target) || source === undefined) {
          return true;
        }
        // A cast function is a `FuncExpr`; PostgreSQL looks through any other cast to its operand.
        return castIsFunction(source, target.success) === false
          ? behaviorNode(value.expression)
          : true;
      }
      case "FunctionCall": {
        const catalog = value.schema === undefined || value.schema === "pg_catalog";
        return (
          value.over === undefined &&
          value.window === undefined &&
          value.filter === undefined &&
          value.withinGroup === undefined &&
          !(catalog && builtinAggregateNames().has(value.name))
        );
      }
      default: {
        return plainTags.has(value._tag);
      }
    }
  };

  /** `column` is the `JSON_TABLE` column the behavior is of. */
  const checkBehavior = (
    tag: keyof typeof allowedBehaviors,
    behavior: JsonBehavior | undefined,
    on: "EMPTY" | "ERROR",
    target: Typed,
    column?: string,
  ) => {
    if (behavior === undefined) {
      return;
    }
    const allowed: readonly string[] = allowedBehaviors[tag];
    if (!allowed.includes(behavior.kind)) {
      refuse(`invalid ON ${on} behavior${column === undefined ? "" : ` for column "${column}"`}`);
    } else if (behavior.kind === "DEFAULT") {
      const top = behaviorNode(behavior.value);
      if (!top) {
        refuse(
          "can only specify a constant, non-aggregate function, or operator expression for DEFAULT",
        );
      } else if (holdsColumn(behavior.value)) {
        refuse("DEFAULT expression must not contain column references");
      } else if (
        behavior.value._tag === "FunctionCall" &&
        (behavior.value.schema === undefined || behavior.value.schema === "pg_catalog") &&
        builtinSetReturningNames.has(behavior.value.name)
      ) {
        refuse("DEFAULT expression must not return a set");
      } else if (target !== undefined) {
        const refusal = castRefusal(typeOf(behavior.value), target);
        if (refusal !== undefined) {
          const from = typeOf(behavior.value);
          refuse(
            `cannot cast behavior expression of type ${from === undefined ? "unknown" : typeLabel(from)} to ${typeLabel(target)}`,
          );
        }
      }
    }
  };

  /** The context item, the path and the arguments of a query function or `JSON_TABLE`. */
  const checkQuery = (call: {
    readonly context: JsonValue;
    readonly passing?: readonly { readonly value: JsonValue }[];
    /** Absent: the path is a string constant, which no type refuses. */
    readonly path?: Expression;
  }) => {
    const context = call.context;
    const type = typeOf(context.expression);
    encodingOf(context.format, type, false);
    // A `bytea` is a document only with `FORMAT JSON`; any other type is cast to `jsonb`.
    if (context.format === undefined || !isBytea(type)) {
      const refusal = castRefusal(type, named("jsonb"));
      if (refusal !== undefined) {
        refuse(refusal.message);
      }
    }
    const path = call.path === undefined ? undefined : typeOf(call.path);
    if (path !== undefined && castRefusal(path, named("jsonpath")) !== undefined) {
      refuse(`JSON path expression must be of type jsonpath, not of type ${typeLabel(path)}`);
    }
    for (const item of call.passing ?? []) {
      encodingOf(item.value.format, typeOf(item.value.expression), false);
    }
  };

  return { checkBehavior, checkConstructed, checkQuery, checkValue, encodingOf, refuse, returned };
};

/** The type of a SQL/JSON call, with the refusals PostgreSQL makes of it. */
export const jsonType = (expression: Expression, typing: JsonTyping): Typed => {
  const { columns, typeOf } = typing;
  const { checkBehavior, checkConstructed, checkQuery, checkValue, encodingOf, refuse, returned } =
    jsonChecks(typing);
  switch (expression._tag) {
    case "JsonObjectCall": {
      for (const entry of expression.entries) {
        typeOf(entry.key);
        checkValue(entry.value);
      }
      return checkConstructed(expression.returning);
    }
    case "JsonObjectAggCall": {
      typeOf(expression.entry.key);
      checkValue(expression.entry.value);
      if (expression.filter !== undefined) {
        typeOf(expression.filter);
      }
      return checkConstructed(expression.returning);
    }
    case "JsonArrayCall": {
      for (const item of expression.elements) {
        checkValue(item);
      }
      return checkConstructed(expression.returning);
    }
    case "JsonArrayAggCall": {
      checkValue(expression.value);
      for (const term of expression.orderBy ?? []) {
        typeOf(term.expression);
      }
      if (expression.filter !== undefined) {
        typeOf(expression.filter);
      }
      return checkConstructed(expression.returning);
    }
    case "JsonArraySubquery": {
      const found = columns(expression.query);
      if (found !== undefined && found.length !== 1) {
        refuse("subquery must return only one column");
      } else if (found !== undefined) {
        const type = found[0];
        encodingOf(expression.format, type, false);
        if (expression.format !== undefined && textual(type, true) === false) {
          refuse("cannot use non-string types with explicit FORMAT JSON clause");
        }
      }
      return checkConstructed(expression.returning);
    }
    case "JsonParseCall": {
      const type = typeOf(expression.value.expression);
      encodingOf(expression.value.format, type, false);
      const refusal = isBytea(type) ? undefined : castRefusal(type, json);
      if (refusal !== undefined) {
        refuse(refusal.message);
      }
      return json;
    }
    case "JsonScalarCall": {
      typeOf(expression.expression);
      return json;
    }
    case "JsonSerializeCall": {
      checkValue(expression.value, expression.value.format === undefined);
      const target = returned(expression.returning);
      if (expression.returning !== undefined && target !== undefined) {
        if (target.dimensions !== undefined || textual(target, false) === false) {
          refuse(`cannot use type ${typeLabel(target)} in RETURNING clause of JSON_SERIALIZE()`);
        } else {
          encodingOf(expression.returning.format, target, true);
        }
      }
      return target ?? named("text");
    }
    case "JsonExistsCall": {
      checkQuery(expression);
      checkBehavior("JsonExistsCall", expression.onError, "ERROR", undefined);
      return named("boolean");
    }
    case "JsonValueCall": {
      checkQuery(expression);
      const target = returned(expression.returning) ?? named("text");
      if (expression.returning?.format !== undefined) {
        refuse("cannot specify FORMAT JSON in RETURNING clause of JSON_VALUE()");
      }
      checkBehavior("JsonValueCall", expression.onEmpty, "EMPTY", target);
      checkBehavior("JsonValueCall", expression.onError, "ERROR", target);
      return target;
    }
    case "JsonQueryCall": {
      checkQuery(expression);
      const target = returned(expression.returning) ?? named("jsonb");
      const { format } = expression.returning ?? {};
      if (format !== undefined) {
        if (textual(target, true) === false) {
          refuse("cannot use JSON format with non-string output types");
        } else {
          encodingOf(format, target, true);
        }
      }
      if (expression.wrapper !== undefined && expression.wrapper !== "WITHOUT") {
        if (expression.quotes === "OMIT") {
          refuse("SQL/JSON QUOTES behavior must not be specified when WITH WRAPPER is used");
        }
      }
      checkBehavior("JsonQueryCall", expression.onEmpty, "EMPTY", target);
      checkBehavior("JsonQueryCall", expression.onError, "ERROR", target);
      return target;
    }
    default: {
      return undefined;
    }
  }
};

/** What `IS JSON` refuses of its operand's type. */
export const checkIsJson = (type: Typed, problem: JsonTyping["problem"]): void => {
  if (type !== undefined && textual(type, true) === false) {
    problem({
      code: "IncompatibleChange",
      message: `cannot use type ${typeLabel(type)} in IS JSON predicate`,
    });
  }
};

/**
 * The columns of a `JSON_TABLE`, named as written and typed by their `COLUMNS` clause (`FOR
 * ORDINALITY` `integer`, `EXISTS` and the value columns the type written), with the refusals
 * PostgreSQL makes of the table (parse_jsontable.c). A column is a `JSON_QUERY` when it has a
 * format, wrapper or quotes clause or a `json` or `jsonb` type, and a `JSON_VALUE` otherwise.
 */
export const jsonTableColumns = (
  item: JsonTable,
  typing: JsonTyping,
): readonly (readonly [name: string, type: Typed])[] => {
  const { checkBehavior, checkQuery, encodingOf, refuse } = jsonChecks(typing);
  const typed = (type: TypeName): Typed => {
    const found = toDataType(type);
    return Result.isSuccess(found) ? found.success : undefined;
  };
  if (item.path._tag !== "StringLiteral") {
    refuse("only string constants are supported in JSON_TABLE path specification");
  }
  checkQuery({
    context: item.context,
    ...(item.passing === undefined ? {} : { passing: item.passing }),
  });
  checkBehavior("JsonTable", item.onError, "ERROR", undefined);
  const check = (columns: readonly JsonTableColumn[]) => {
    for (const column of columns) {
      switch (column._tag) {
        case "JsonTableNestedPath": {
          check(column.columns);
          break;
        }
        case "JsonTableExistsColumn": {
          checkBehavior("JsonExistsCall", column.onError, "ERROR", undefined, column.name);
          break;
        }
        case "JsonTableValueColumn": {
          const target = typed(column.type);
          const query =
            column.format !== undefined ||
            column.wrapper !== undefined ||
            column.quotes !== undefined ||
            (target?.dimensions === undefined &&
              (target?.name === "json" || target?.name === "jsonb"));
          if (column.format !== undefined) {
            if (textual(target, true) === false) {
              refuse("cannot use JSON format with non-string output types");
            } else {
              encodingOf(column.format, target, true);
            }
          }
          if (
            column.wrapper !== undefined &&
            column.wrapper !== "WITHOUT" &&
            column.quotes === "OMIT"
          ) {
            refuse("SQL/JSON QUOTES behavior must not be specified when WITH WRAPPER is used");
          }
          const tag = query ? "JsonQueryCall" : "JsonValueCall";
          checkBehavior(tag, column.onEmpty, "EMPTY", target, column.name);
          checkBehavior(tag, column.onError, "ERROR", target, column.name);
          break;
        }
        default: {
          break;
        }
      }
    }
  };
  check(item.columns);
  return jsonTableLeaves(item.columns).map((column) => [
    column.name,
    column._tag === "JsonTableOrdinalityColumn" ? named("integer") : typed(column.type),
  ]);
};
