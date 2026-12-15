// The SQL/JSON members of PostgreSQL's expression (ADR 0057 Decision 9.2, `gram.y`'s
// `func_expr_common_subexpr` and `a_expr IS [NOT] JSON`): the constructors, the predicate and the
// query functions, each a typed node that encodes back canonically.
import { Effect } from "effect";

import {
  attempt,
  built,
  encodeError,
  expect,
  make,
  parseError,
  read,
  refusalOf,
} from "@uncutsql/codec";
import type { Codec, Cursor, EncodeError, ParseError, Read, SourceNode } from "@uncutsql/codec";
import { lowercaseAscii, uppercaseAscii } from "@uncutsql/core/utils";

import { keyword, punctuation } from "../lexical.ts";
import type { PostgresNames } from "../lexical.ts";
import type { OrderTerm, Query, WindowDefinition } from "../query/types.ts";
import type { TypeName } from "../type-name.ts";
import {
  closed,
  closeParen,
  comma,
  decodeList,
  firstOf,
  opened,
  startsQuery,
} from "./call-helpers.ts";
import { infix, rejectAt } from "./members.ts";
import type { ExpressionMember, InfixMember } from "./members.ts";
import { precedence } from "./precedence.ts";
import { jsonEncodings, jsonWrappers } from "./types.ts";
import type {
  CallArgument,
  Expression,
  IsJsonExpression,
  JsonArrayAggCall,
  JsonArrayCall,
  JsonArraySubquery,
  JsonBehavior,
  JsonExistsCall,
  JsonFormat,
  JsonKeyValue,
  JsonNullHandling,
  JsonObjectAggCall,
  JsonObjectCall,
  JsonParseCall,
  JsonPassing,
  JsonQueryCall,
  JsonReturning,
  JsonScalarCall,
  JsonSerializeCall,
  JsonValue,
  JsonValueCall,
} from "./types.ts";

/** The members of the SQL/JSON forms, under the tag of the node each one writes. */
export interface JsonMembers {
  readonly IsJsonExpression: InfixMember<IsJsonExpression, Expression>;
  readonly JsonArrayAggCall: ExpressionMember<JsonArrayAggCall, Expression>;
  readonly JsonArrayCall: ExpressionMember<JsonArrayCall, Expression>;
  readonly JsonArraySubquery: ExpressionMember<JsonArraySubquery, Expression>;
  readonly JsonExistsCall: ExpressionMember<JsonExistsCall, Expression>;
  readonly JsonObjectAggCall: ExpressionMember<JsonObjectAggCall, Expression>;
  readonly JsonObjectCall: ExpressionMember<JsonObjectCall, Expression>;
  readonly JsonParseCall: ExpressionMember<JsonParseCall, Expression>;
  readonly JsonQueryCall: ExpressionMember<JsonQueryCall, Expression>;
  readonly JsonScalarCall: ExpressionMember<JsonScalarCall, Expression>;
  readonly JsonSerializeCall: ExpressionMember<JsonSerializeCall, Expression>;
  readonly JsonValueCall: ExpressionMember<JsonValueCall, Expression>;
}

/** What the members borrow from the expression they are part of. */
export interface JsonContext {
  readonly at: (minimum: number) => Codec<Expression>;
  readonly callArgument: Codec<Expression>;
  readonly callTail: (cursor: Cursor) => Effect.Effect<
    {
      readonly filter?: Expression;
      readonly next: Cursor;
      readonly nodes: readonly SourceNode[];
      readonly over?: WindowDefinition;
      readonly window?: string;
    },
    ParseError
  >;
  readonly encodeCallTail: (value: {
    readonly filter?: Expression;
    readonly over?: WindowDefinition;
    readonly window?: string;
  }) => Effect.Effect<readonly string[], EncodeError>;
  readonly encodeTerms: (terms: readonly OrderTerm[]) => Effect.Effect<string, EncodeError>;
  readonly expression: Codec<Expression>;
  readonly names: PostgresNames;
  readonly orderByClause: (
    cursor: Cursor,
  ) => Effect.Effect<Read<readonly OrderTerm[]> | undefined, ParseError>;
  readonly query: Codec<Query>;
  readonly typeName: Codec<TypeName>;
}

const w = {
  absent: keyword("ABSENT"),
  array: keyword("ARRAY"),
  as: keyword("AS"),
  conditional: keyword("CONDITIONAL"),
  default: keyword("DEFAULT"),
  empty: keyword("EMPTY"),
  encoding: keyword("ENCODING"),
  error: keyword("ERROR"),
  false: keyword("FALSE"),
  format: keyword("FORMAT"),
  is: keyword("IS"),
  json: keyword("JSON"),
  jsonArray: keyword("JSON_ARRAY"),
  jsonArrayagg: keyword("JSON_ARRAYAGG"),
  jsonExists: keyword("JSON_EXISTS"),
  jsonObject: keyword("JSON_OBJECT"),
  jsonObjectagg: keyword("JSON_OBJECTAGG"),
  jsonQuery: keyword("JSON_QUERY"),
  jsonScalar: keyword("JSON_SCALAR"),
  jsonSerialize: keyword("JSON_SERIALIZE"),
  jsonValue: keyword("JSON_VALUE"),
  keep: keyword("KEEP"),
  keys: keyword("KEYS"),
  not: keyword("NOT"),
  null: keyword("NULL"),
  object: keyword("OBJECT"),
  omit: keyword("OMIT"),
  on: keyword("ON"),
  passing: keyword("PASSING"),
  quotes: keyword("QUOTES"),
  returning: keyword("RETURNING"),
  scalar: keyword("SCALAR"),
  string: keyword("STRING"),
  true: keyword("TRUE"),
  unconditional: keyword("UNCONDITIONAL"),
  unique: keyword("UNIQUE"),
  unknown: keyword("UNKNOWN"),
  value: keyword("VALUE"),
  with: keyword("WITH"),
  without: keyword("WITHOUT"),
  wrapper: keyword("WRAPPER"),
};
const colon = punctuation(":");

const jsonKinds = [
  [w.value, "VALUE"],
  [w.array, "ARRAY"],
  [w.object, "OBJECT"],
  [w.scalar, "SCALAR"],
] as const;

const simpleBehaviors = [
  [w.error, "ERROR"],
  [w.null, "NULL"],
  [w.true, "TRUE"],
  [w.false, "FALSE"],
  [w.unknown, "UNKNOWN"],
] as const;

const behaviorKinds: ReadonlySet<string> = new Set([
  "DEFAULT",
  "EMPTY ARRAY",
  "EMPTY OBJECT",
  "ERROR",
  "FALSE",
  "NULL",
  "TRUE",
  "UNKNOWN",
]);

const written = (nodes: readonly SourceNode[], reads: readonly (Read<unknown> | undefined)[]) => {
  const all = [...nodes];
  for (const item of reads) {
    all.push(...(item?.nodes ?? []));
  }
  return all;
};

const isBoolean = (value: unknown): value is boolean => typeof value === "boolean";

export const jsonMembers = (context: JsonContext): JsonMembers => {
  const { at, callTail, encodeCallTail, encodeTerms, expression, names, orderByClause, query } =
    context;
  const atPrimary = at(precedence.primary);
  const atAboveIs = at(precedence.is + 1);

  /** `FORMAT JSON [ENCODING name]`, or `undefined` without `FORMAT JSON`. */
  const formatClause = (cursor: Cursor): Effect.Effect<Read<JsonFormat> | undefined, ParseError> =>
    Effect.gen(function* () {
      const format = yield* attempt(w.format, cursor);
      const json = format && (yield* attempt(w.json, format.next));
      if (json === undefined) {
        return undefined;
      }
      const encoding = yield* attempt(w.encoding, json.next);
      if (encoding === undefined) {
        return read<JsonFormat>({}, json.next);
      }
      const name = yield* expect(names.columnId, encoding.next);
      const found = jsonEncodings.find((item) => item === uppercaseAscii(name.value));
      if (found === undefined) {
        return yield* rejectAt(
          encoding.next,
          `a JSON encoding (unrecognized JSON encoding: ${lowercaseAscii(name.value)})`,
        );
      }
      return read<JsonFormat>({ encoding: found }, name.next);
    });

  const encodeFormat = (format: JsonFormat | undefined): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      if (format === undefined) {
        return "";
      }
      if (format.encoding !== undefined && !jsonEncodings.includes(format.encoding)) {
        return yield* encodeError(`Unknown JSON encoding: ${String(format.encoding)}`);
      }
      return ` FORMAT JSON${format.encoding === undefined ? "" : ` ENCODING ${format.encoding}`}`;
    });

  /** `expression [FORMAT JSON [ENCODING …]]`. */
  const jsonValue = (cursor: Cursor): Effect.Effect<Read<JsonValue>, ParseError> =>
    Effect.gen(function* () {
      const value = yield* expect(expression, cursor);
      const format = yield* formatClause(value.next);
      return read<JsonValue>(
        {
          expression: value.value,
          ...(format === undefined ? {} : { format: format.value }),
        },
        format?.next ?? value.next,
        value.nodes,
      );
    });

  const encodeValue = (value: JsonValue): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      return `${yield* expression.encode(value.expression)}${yield* encodeFormat(value.format)}`;
    });

  /** `RETURNING type [FORMAT JSON [ENCODING …]]`, or `undefined` without `RETURNING`. */
  const returningClause = (
    cursor: Cursor,
  ): Effect.Effect<Read<JsonReturning> | undefined, ParseError> =>
    Effect.gen(function* () {
      const word = yield* attempt(w.returning, cursor);
      if (word === undefined) {
        return undefined;
      }
      const type = yield* expect(context.typeName, word.next);
      const format = yield* formatClause(type.next);
      return read<JsonReturning>(
        { ...(format === undefined ? {} : { format: format.value }), type: type.value },
        format?.next ?? type.next,
        type.nodes,
      );
    });

  const encodeReturning = (returning: JsonReturning | undefined) =>
    Effect.gen(function* () {
      if (returning === undefined) {
        return "";
      }
      const type = yield* context.typeName.encode(returning.type);
      return `RETURNING ${type}${yield* encodeFormat(returning.format)}`;
    });

  /** `NULL ON NULL` or `ABSENT ON NULL`. */
  const nullClause = (
    cursor: Cursor,
  ): Effect.Effect<Read<JsonNullHandling> | undefined, ParseError> =>
    Effect.gen(function* () {
      const found = yield* firstOf(
        [
          [w.null, "NULL"],
          [w.absent, "ABSENT"],
        ],
        cursor,
      );
      if (found === undefined) {
        return undefined;
      }
      const on = yield* expect(w.on, found.next);
      const end = yield* expect(w.null, on.next);
      return read(found.value as JsonNullHandling, end.next);
    });

  const encodeNull = (value: JsonNullHandling | undefined): Effect.Effect<string, EncodeError> =>
    value === undefined
      ? Effect.succeed("")
      : value === "NULL" || value === "ABSENT"
        ? Effect.succeed(`${value} ON NULL`)
        : encodeError(`Unknown null handling: ${String(value)}`);

  /** `WITH UNIQUE [KEYS]` (true) or `WITHOUT UNIQUE [KEYS]` (false). */
  const uniqueClause = (cursor: Cursor): Effect.Effect<Read<boolean> | undefined, ParseError> =>
    Effect.gen(function* () {
      const found = yield* firstOf(
        [
          [w.with, "WITH"],
          [w.without, "WITHOUT"],
        ],
        cursor,
      );
      const unique = found && (yield* attempt(w.unique, found.next));
      if (found === undefined || unique === undefined) {
        return undefined;
      }
      const keys = yield* attempt(w.keys, unique.next);
      return read(found.value === "WITH", keys?.next ?? unique.next);
    });

  const encodeUnique = (value: boolean | undefined): Effect.Effect<string, EncodeError> =>
    value === undefined
      ? Effect.succeed("")
      : isBoolean(value)
        ? Effect.succeed(value ? "WITH UNIQUE KEYS" : "WITHOUT UNIQUE KEYS")
        : encodeError("Unique keys are true or false");

  /** The non-empty clauses of a call, separated by spaces. */
  const joined = (parts: readonly string[]): string =>
    parts.filter((part) => part !== "").join(" ");

  /**
   * `key VALUE value` or `key : value`. A key before `VALUE` is a `c_expr`: a longer expression
   * there is refused at `VALUE`. `undefined` when the cursor does not start an entry.
   */
  const keyValue = (cursor: Cursor): Effect.Effect<Read<JsonKeyValue> | undefined, ParseError> =>
    Effect.gen(function* () {
      const key = yield* attempt(expression, cursor);
      const valueWord = key && (yield* attempt(w.value, key.next));
      const separator = valueWord ?? (key && (yield* attempt(colon, key.next)));
      if (key === undefined || separator === undefined) {
        return undefined;
      }
      if (valueWord !== undefined) {
        const primary = yield* attempt(atPrimary, cursor);
        // A prefix operator is an `a_expr`, whatever its operand.
        const prefixed =
          primary?.value._tag === "UnaryExpression" || primary?.value._tag === "NotExpression";
        if (primary === undefined || prefixed || primary.next.offset !== key.next.offset) {
          return yield* rejectAt(
            key.next,
            "':' (a key before VALUE is a primary expression: parenthesize it or write ':')",
          );
        }
      }
      const value = yield* jsonValue(separator.next);
      return read<JsonKeyValue>({ key: key.value, value: value.value }, value.next, [
        ...key.nodes,
        ...value.nodes,
      ]);
    });

  const encodeEntry = (entry: JsonKeyValue): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      return `${yield* atPrimary.encode(entry.key)} VALUE ${yield* encodeValue(entry.value)}`;
    });

  /** `path [PASSING value AS name, …]` after the comma of a query function. */
  const passingClause = (
    cursor: Cursor,
  ): Effect.Effect<Read<readonly JsonPassing[]> | undefined, ParseError> =>
    Effect.gen(function* () {
      const word = yield* attempt(w.passing, cursor);
      if (word === undefined) {
        return undefined;
      }
      const items: JsonPassing[] = [];
      const nodes: SourceNode[] = [];
      let next = word.next;
      while (true) {
        const value = yield* jsonValue(next);
        const as = yield* expect(w.as, value.next);
        const name = yield* expect(names.columnLabel, as.next);
        items.push({ name: name.value, value: value.value });
        nodes.push(...value.nodes);
        next = name.next;
        const separator = yield* attempt(comma, next);
        if (separator === undefined) {
          return read<readonly JsonPassing[]>(items, next, nodes);
        }
        next = separator.next;
      }
    });

  const encodePassing = (passing: readonly JsonPassing[] | undefined) =>
    Effect.gen(function* () {
      if (passing === undefined) {
        return "";
      }
      if (!Array.isArray(passing) || passing.length === 0) {
        return yield* encodeError("PASSING needs at least one value");
      }
      const parts: string[] = [];
      for (const item of passing) {
        parts.push(
          `${yield* encodeValue(item.value)} AS ${yield* names.columnLabel.encode(item.name)}`,
        );
      }
      return `PASSING ${parts.join(", ")}`;
    });

  /** A behavior: `DEFAULT expression`, `ERROR`, `NULL`, `TRUE`, `FALSE`, `UNKNOWN`, `EMPTY […]`. */
  const behavior = (cursor: Cursor): Effect.Effect<Read<JsonBehavior> | undefined, ParseError> =>
    Effect.gen(function* () {
      const fallback = yield* attempt(w.default, cursor);
      if (fallback !== undefined) {
        const value = yield* expect(expression, fallback.next);
        return read<JsonBehavior>({ kind: "DEFAULT", value: value.value }, value.next, value.nodes);
      }
      const simple = yield* firstOf(simpleBehaviors, cursor);
      if (simple !== undefined) {
        return read<JsonBehavior>({ kind: simple.value as "ERROR" }, simple.next);
      }
      const empty = yield* attempt(w.empty, cursor);
      if (empty === undefined) {
        return undefined;
      }
      const kind = yield* firstOf(
        [
          [w.array, "EMPTY ARRAY"],
          [w.object, "EMPTY OBJECT"],
        ],
        empty.next,
      );
      return read<JsonBehavior>(
        { kind: (kind?.value ?? "EMPTY ARRAY") as "EMPTY ARRAY" },
        kind?.next ?? empty.next,
      );
    });

  interface Behaviors {
    readonly next: Cursor;
    readonly nodes: readonly SourceNode[];
    readonly onEmpty?: JsonBehavior;
    readonly onError?: JsonBehavior;
  }

  /**
   * `behavior ON EMPTY`, `behavior ON ERROR` or both, in that order; `ON EMPTY` only where the
   * function has one.
   */
  const behaviors = (cursor: Cursor, withEmpty: boolean): Effect.Effect<Behaviors, ParseError> =>
    Effect.gen(function* () {
      const first = yield* behavior(cursor);
      if (first === undefined) {
        return { next: cursor, nodes: [] };
      }
      const on = yield* expect(w.on, first.next);
      const empty = withEmpty ? yield* attempt(w.empty, on.next) : undefined;
      if (empty === undefined) {
        const error = yield* expect(w.error, on.next);
        return { next: error.next, nodes: first.nodes, onError: first.value };
      }
      const second = yield* behavior(empty.next);
      if (second === undefined) {
        return { next: empty.next, nodes: first.nodes, onEmpty: first.value };
      }
      const secondOn = yield* expect(w.on, second.next);
      const error = yield* expect(w.error, secondOn.next);
      return {
        next: error.next,
        nodes: [...first.nodes, ...second.nodes],
        onEmpty: first.value,
        onError: second.value,
      };
    });

  const encodeBehavior = (
    value: JsonBehavior | undefined,
    on: "EMPTY" | "ERROR",
  ): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      if (value === undefined) {
        return "";
      }
      if (!behaviorKinds.has(value.kind)) {
        return yield* encodeError(`Unknown JSON behavior: ${String(value.kind)}`);
      }
      return value.kind === "DEFAULT"
        ? `DEFAULT ${yield* expression.encode(value.value)} ON ${on}`
        : `${value.kind} ON ${on}`;
    });

  /** The `)` of a call whose operands ended at `last`. */
  const finish = <A>(
    value: A,
    tag: string,
    cursor: Cursor,
    last: Cursor,
    nodes: readonly SourceNode[],
  ) => closed(value, tag, cursor, read(undefined, last, [...nodes]), []);

  const JsonObjectCall: ExpressionMember<JsonObjectCall, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const open = yield* opened(w.jsonObject, cursor);
        const empty = yield* attempt(closeParen, open.next);
        if (empty !== undefined) {
          return built(
            "JsonObjectCall",
            { _tag: "JsonObjectCall", entries: [] },
            cursor,
            empty.next,
            [],
          );
        }
        const only = yield* returningClause(open.next);
        if (only !== undefined) {
          return yield* finish(
            { _tag: "JsonObjectCall" as const, entries: [], returning: only.value },
            "JsonObjectCall",
            cursor,
            only.next,
            only.nodes,
          );
        }
        const first = yield* keyValue(open.next);
        if (first === undefined) {
          return yield* legacyObject(cursor, open.next);
        }
        const entries = [first.value];
        const nodes: SourceNode[] = [...first.nodes];
        let next = first.next;
        while (true) {
          const separator = yield* attempt(comma, next);
          if (separator === undefined) {
            break;
          }
          const entry = yield* keyValue(separator.next);
          if (entry === undefined) {
            return yield* rejectAt(separator.next, "a key and a value (key VALUE value)");
          }
          entries.push(entry.value);
          nodes.push(...entry.nodes);
          next = entry.next;
        }
        const nulls = yield* nullClause(next);
        const unique = yield* uniqueClause(nulls?.next ?? next);
        const returning = yield* returningClause(unique?.next ?? nulls?.next ?? next);
        return yield* finish(
          {
            _tag: "JsonObjectCall" as const,
            entries,
            ...(nulls === undefined ? {} : { nullHandling: nulls.value }),
            ...(returning === undefined ? {} : { returning: returning.value }),
            ...(unique === undefined ? {} : { uniqueKeys: unique.value }),
          },
          "JsonObjectCall",
          cursor,
          returning?.next ?? unique?.next ?? nulls?.next ?? next,
          written(nodes, [returning]),
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        const entries: string[] = [];
        for (const entry of value.entries ?? []) {
          entries.push(yield* encodeEntry(entry));
        }
        if (
          entries.length === 0 &&
          (value.nullHandling !== undefined || value.uniqueKeys !== undefined)
        ) {
          return yield* encodeError("JSON_OBJECT clauses need at least one entry");
        }
        return `JSON_OBJECT(${joined([
          entries.join(", "),
          yield* encodeNull(value.nullHandling),
          yield* encodeUnique(value.uniqueKeys),
          yield* encodeReturning(value.returning),
        ])})`;
      }),
    precedence: precedence.primary,
    ...refusalOf(w.jsonObject),
  };

  /** `JSON_OBJECT(arguments)` that is no entry: the call of the function `json_object`. */
  const legacyObject = (
    cursor: Cursor,
    open: Cursor,
  ): Effect.Effect<Read<Expression>, ParseError> =>
    Effect.gen(function* () {
      const list = yield* decodeList(context.callArgument, open);
      const variadic = list.value.find(
        (item): item is CallArgument => item._tag === "CallArgument" && item.variadic === true,
      );
      if (variadic !== undefined) {
        return yield* rejectAt(open, "a key and a value (key VALUE value)");
      }
      const close = yield* expect(closeParen, list.next);
      return built(
        "FunctionCall",
        { _tag: "FunctionCall", arguments: list.value, name: "json_object", schema: "pg_catalog" },
        cursor,
        close.next,
        list.nodes,
      );
    });

  const JsonArrayCall: ExpressionMember<JsonArrayCall, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const open = yield* opened(w.jsonArray, cursor);
        const empty = yield* attempt(closeParen, open.next);
        if (empty !== undefined) {
          return built(
            "JsonArrayCall",
            { _tag: "JsonArrayCall", elements: [] },
            cursor,
            empty.next,
            [],
          );
        }
        const only = yield* returningClause(open.next);
        if (only !== undefined) {
          return yield* finish(
            { _tag: "JsonArrayCall" as const, elements: [], returning: only.value },
            "JsonArrayCall",
            cursor,
            only.next,
            only.nodes,
          );
        }
        if (yield* startsQuery(open.next)) {
          return yield* subqueryCall(cursor, open.next);
        }
        const elements: JsonValue[] = [];
        const nodes: SourceNode[] = [];
        let next = open.next;
        while (true) {
          const item = yield* jsonValue(next);
          elements.push(item.value);
          nodes.push(...item.nodes);
          next = item.next;
          const separator = yield* attempt(comma, next);
          if (separator === undefined) {
            break;
          }
          next = separator.next;
        }
        const nulls = yield* nullClause(next);
        const returning = yield* returningClause(nulls?.next ?? next);
        return yield* finish(
          {
            _tag: "JsonArrayCall" as const,
            elements,
            ...(nulls === undefined ? {} : { nullHandling: nulls.value }),
            ...(returning === undefined ? {} : { returning: returning.value }),
          },
          "JsonArrayCall",
          cursor,
          returning?.next ?? nulls?.next ?? next,
          written(nodes, [returning]),
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        const elements: string[] = [];
        for (const item of value.elements ?? []) {
          elements.push(yield* encodeValue(item));
        }
        if (elements.length === 0 && value.nullHandling !== undefined) {
          return yield* encodeError("JSON_ARRAY null handling needs at least one value");
        }
        return `JSON_ARRAY(${joined([
          elements.join(", "),
          yield* encodeNull(value.nullHandling),
          yield* encodeReturning(value.returning),
        ])})`;
      }),
    precedence: precedence.primary,
    ...refusalOf(w.jsonArray),
  };

  /** `JSON_ARRAY(query …`: the query of one column, then its format and `RETURNING`. */
  const subqueryCall = (
    cursor: Cursor,
    start: Cursor,
  ): Effect.Effect<Read<Expression>, ParseError> =>
    Effect.gen(function* () {
      const body = yield* expect(query, start);
      const format = yield* formatClause(body.next);
      const returning = yield* returningClause(format?.next ?? body.next);
      return yield* finish(
        {
          _tag: "JsonArraySubquery" as const,
          ...(format === undefined ? {} : { format: format.value }),
          query: body.value,
          ...(returning === undefined ? {} : { returning: returning.value }),
        },
        "JsonArraySubquery",
        cursor,
        returning?.next ?? format?.next ?? body.next,
        written(body.nodes, [returning]),
      );
    });

  /** Written by `JsonArrayCall`, which reads the query form: this member only encodes it. */
  const JsonArraySubquery: ExpressionMember<JsonArraySubquery, Expression> = {
    bExpr: true,
    decode: undefined,
    encode: (value) =>
      Effect.gen(function* () {
        const body = yield* query.encode(value.query);
        return `JSON_ARRAY(${joined([
          body + (yield* encodeFormat(value.format)),
          yield* encodeReturning(value.returning),
        ])})`;
      }),
    precedence: precedence.primary,
  };

  const JsonObjectAggCall: ExpressionMember<JsonObjectAggCall, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const open = yield* opened(w.jsonObjectagg, cursor);
        const entry = yield* keyValue(open.next);
        if (entry === undefined) {
          return yield* rejectAt(open.next, "a key and a value (key VALUE value)");
        }
        const nulls = yield* nullClause(entry.next);
        const unique = yield* uniqueClause(nulls?.next ?? entry.next);
        const returning = yield* returningClause(unique?.next ?? nulls?.next ?? entry.next);
        const last = returning?.next ?? unique?.next ?? nulls?.next ?? entry.next;
        const close = yield* expect(closeParen, last);
        const tail = yield* callTail(close.next);
        return built(
          "JsonObjectAggCall",
          {
            _tag: "JsonObjectAggCall" as const,
            entry: entry.value,
            ...(tail.filter === undefined ? {} : { filter: tail.filter }),
            ...(nulls === undefined ? {} : { nullHandling: nulls.value }),
            ...(tail.over === undefined ? {} : { over: tail.over }),
            ...(returning === undefined ? {} : { returning: returning.value }),
            ...(unique === undefined ? {} : { uniqueKeys: unique.value }),
            ...(tail.window === undefined ? {} : { window: tail.window }),
          },
          cursor,
          tail.next,
          [...written(entry.nodes, [returning]), ...tail.nodes],
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        const call = `JSON_OBJECTAGG(${joined([
          yield* encodeEntry(value.entry),
          yield* encodeNull(value.nullHandling),
          yield* encodeUnique(value.uniqueKeys),
          yield* encodeReturning(value.returning),
        ])})`;
        return joined([call, ...(yield* encodeCallTail(value))]);
      }),
    precedence: precedence.primary,
    ...refusalOf(w.jsonObjectagg),
  };

  const JsonArrayAggCall: ExpressionMember<JsonArrayAggCall, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const open = yield* opened(w.jsonArrayagg, cursor);
        const item = yield* jsonValue(open.next);
        const ordered = yield* orderByClause(item.next);
        const nulls = yield* nullClause(ordered?.next ?? item.next);
        const returning = yield* returningClause(nulls?.next ?? ordered?.next ?? item.next);
        const last = returning?.next ?? nulls?.next ?? ordered?.next ?? item.next;
        const close = yield* expect(closeParen, last);
        const tail = yield* callTail(close.next);
        return built(
          "JsonArrayAggCall",
          {
            _tag: "JsonArrayAggCall" as const,
            ...(tail.filter === undefined ? {} : { filter: tail.filter }),
            ...(nulls === undefined ? {} : { nullHandling: nulls.value }),
            ...(ordered === undefined ? {} : { orderBy: ordered.value }),
            ...(tail.over === undefined ? {} : { over: tail.over }),
            ...(returning === undefined ? {} : { returning: returning.value }),
            value: item.value,
            ...(tail.window === undefined ? {} : { window: tail.window }),
          },
          cursor,
          tail.next,
          [...written(item.nodes, [ordered, returning]), ...tail.nodes],
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        const call = `JSON_ARRAYAGG(${joined([
          yield* encodeValue(value.value),
          value.orderBy === undefined ? "" : yield* encodeTerms(value.orderBy),
          yield* encodeNull(value.nullHandling),
          yield* encodeReturning(value.returning),
        ])})`;
        return joined([call, ...(yield* encodeCallTail(value))]);
      }),
    precedence: precedence.primary,
    ...refusalOf(w.jsonArrayagg),
  };

  /** `word(` value [`WITH | WITHOUT UNIQUE KEYS`] `)` of `JSON`. */
  const JsonParseCall: ExpressionMember<JsonParseCall, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const open = yield* opened(w.json, cursor);
        const item = yield* jsonValue(open.next);
        const unique = yield* uniqueClause(item.next);
        return yield* finish(
          {
            _tag: "JsonParseCall" as const,
            ...(unique === undefined ? {} : { uniqueKeys: unique.value }),
            value: item.value,
          },
          "JsonParseCall",
          cursor,
          unique?.next ?? item.next,
          item.nodes,
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        return `JSON(${joined([
          yield* encodeValue(value.value),
          yield* encodeUnique(value.uniqueKeys),
        ])})`;
      }),
    precedence: precedence.primary,
    ...refusalOf(w.json),
  };

  const JsonScalarCall: ExpressionMember<JsonScalarCall, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const open = yield* opened(w.jsonScalar, cursor);
        const operand = yield* expect(expression, open.next);
        return yield* closed(
          { _tag: "JsonScalarCall" as const, expression: operand.value },
          "JsonScalarCall",
          cursor,
          operand,
          [operand],
        );
      }),
    encode: (value) =>
      Effect.map(expression.encode(value.expression), (operand) => `JSON_SCALAR(${operand})`),
    precedence: precedence.primary,
    ...refusalOf(w.jsonScalar),
  };

  const JsonSerializeCall: ExpressionMember<JsonSerializeCall, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const open = yield* opened(w.jsonSerialize, cursor);
        const item = yield* jsonValue(open.next);
        const returning = yield* returningClause(item.next);
        return yield* finish(
          {
            _tag: "JsonSerializeCall" as const,
            ...(returning === undefined ? {} : { returning: returning.value }),
            value: item.value,
          },
          "JsonSerializeCall",
          cursor,
          returning?.next ?? item.next,
          written(item.nodes, [returning]),
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        return `JSON_SERIALIZE(${joined([
          yield* encodeValue(value.value),
          yield* encodeReturning(value.returning),
        ])})`;
      }),
    precedence: precedence.primary,
    ...refusalOf(w.jsonSerialize),
  };

  /** `IS [NOT] JSON [VALUE | ARRAY | OBJECT | SCALAR] [WITH | WITHOUT UNIQUE KEYS]`. */
  const isJson = make<{
    readonly kind?: IsJsonExpression["kind"];
    readonly negated: boolean;
    readonly uniqueKeys?: boolean;
  }>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const is = yield* w.is.decode(cursor);
        const not = yield* attempt(w.not, is.next);
        const json = yield* attempt(w.json, not?.next ?? is.next);
        if (json === undefined) {
          return yield* Effect.fail(parseError(cursor, "IS"));
        }
        const kind = yield* firstOf(jsonKinds, json.next);
        const unique = yield* uniqueClause(kind?.next ?? json.next);
        return read(
          {
            ...(kind === undefined ? {} : { kind: kind.value as IsJsonExpression["kind"] }),
            negated: not !== undefined,
            ...(unique === undefined ? {} : { uniqueKeys: unique.value }),
          },
          unique?.next ?? kind?.next ?? json.next,
        );
      }),
    encode: () => encodeError("An operator is written by the member of its node"),
  });
  const IsJsonExpression: InfixMember<IsJsonExpression, Expression> = {
    bExpr: false,
    continuation: infix<
      Expression,
      {
        readonly kind?: IsJsonExpression["kind"];
        readonly negated: boolean;
        readonly uniqueKeys?: boolean;
      }
    >({
      binding: () => precedence.is,
      operator: isJson,
      postfix: true,
      read: (start, left, found) =>
        Effect.succeed(
          built(
            "IsJsonExpression",
            {
              _tag: "IsJsonExpression",
              expression: left.value,
              ...(found.value.kind === undefined ? {} : { kind: found.value.kind }),
              negated: found.value.negated,
              ...(found.value.uniqueKeys === undefined
                ? {}
                : { uniqueKeys: found.value.uniqueKeys }),
            },
            start,
            found.next,
            left.nodes,
          ),
        ),
    }),
    decode: undefined,
    encode: (value) =>
      Effect.gen(function* () {
        if (!isBoolean(value.negated)) {
          return yield* encodeError("Invalid IS JSON");
        }
        if (value.kind !== undefined && !jsonKinds.some(([, kind]) => kind === value.kind)) {
          return yield* encodeError(`Unknown IS JSON kind: ${String(value.kind)}`);
        }
        const operand = yield* atAboveIs.encode(value.expression);
        return joined([
          operand,
          `IS ${value.negated ? "NOT " : ""}JSON`,
          value.kind ?? "",
          yield* encodeUnique(value.uniqueKeys),
        ]);
      }),
    precedence: precedence.is,
  };

  /** `wrapper WRAPPER`: `WITHOUT`, `WITH`, `WITH CONDITIONAL` or `WITH UNCONDITIONAL`, `ARRAY` optional. */
  const wrapperClause = (
    cursor: Cursor,
  ): Effect.Effect<Read<NonNullable<JsonQueryCall["wrapper"]>> | undefined, ParseError> =>
    Effect.gen(function* () {
      const without = yield* attempt(w.without, cursor);
      const withWord = without === undefined ? yield* attempt(w.with, cursor) : undefined;
      const lead = without ?? withWord;
      if (lead === undefined) {
        return undefined;
      }
      const mode =
        withWord === undefined
          ? undefined
          : yield* firstOf(
              [
                [w.conditional, "WITH CONDITIONAL"],
                [w.unconditional, "WITH UNCONDITIONAL"],
              ],
              withWord.next,
            );
      const array = yield* attempt(w.array, mode?.next ?? lead.next);
      const end = yield* expect(w.wrapper, array?.next ?? mode?.next ?? lead.next);
      return read(
        (without === undefined ? (mode?.value ?? "WITH") : "WITHOUT") as NonNullable<
          JsonQueryCall["wrapper"]
        >,
        end.next,
      );
    });

  /** `KEEP QUOTES` or `OMIT QUOTES`, then the noise `ON SCALAR STRING`. */
  const quotesClause = (
    cursor: Cursor,
  ): Effect.Effect<Read<"KEEP" | "OMIT"> | undefined, ParseError> =>
    Effect.gen(function* () {
      const found = yield* firstOf(
        [
          [w.keep, "KEEP"],
          [w.omit, "OMIT"],
        ],
        cursor,
      );
      if (found === undefined) {
        return undefined;
      }
      const quotes = yield* expect(w.quotes, found.next);
      const on = yield* attempt(w.on, quotes.next);
      if (on === undefined) {
        return read(found.value as "KEEP" | "OMIT", quotes.next);
      }
      const scalar = yield* expect(w.scalar, on.next);
      const string = yield* expect(w.string, scalar.next);
      return read(found.value as "KEEP" | "OMIT", string.next);
    });

  interface QueryFunction {
    readonly context: JsonValue;
    readonly next: Cursor;
    readonly nodes: readonly SourceNode[];
    readonly passing?: readonly JsonPassing[];
    readonly path: Expression;
  }

  /** `(context, path [PASSING …]` of a query function; the cursor is after `(`. */
  const queryHead = (cursor: Cursor): Effect.Effect<QueryFunction, ParseError> =>
    Effect.gen(function* () {
      const item = yield* jsonValue(cursor);
      const separator = yield* expect(comma, item.next);
      const path = yield* expect(expression, separator.next);
      const passing = yield* passingClause(path.next);
      return {
        context: item.value,
        next: passing?.next ?? path.next,
        nodes: [...item.nodes, ...path.nodes, ...(passing?.nodes ?? [])],
        ...(passing === undefined ? {} : { passing: passing.value }),
        path: path.value,
      };
    });

  const encodeHead = (value: {
    readonly context: JsonValue;
    readonly passing?: readonly JsonPassing[];
    readonly path: Expression;
  }) =>
    Effect.gen(function* () {
      return `${yield* encodeValue(value.context)}, ${yield* expression.encode(value.path)}`;
    });

  const JsonExistsCall: ExpressionMember<JsonExistsCall, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const open = yield* opened(w.jsonExists, cursor);
        const head = yield* queryHead(open.next);
        const found = yield* behaviors(head.next, false);
        return yield* finish(
          {
            _tag: "JsonExistsCall" as const,
            context: head.context,
            ...(found.onError === undefined ? {} : { onError: found.onError }),
            ...(head.passing === undefined ? {} : { passing: head.passing }),
            path: head.path,
          },
          "JsonExistsCall",
          cursor,
          found.next,
          [...head.nodes, ...found.nodes],
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        return `JSON_EXISTS(${joined([
          yield* encodeHead(value),
          yield* encodePassing(value.passing),
          yield* encodeBehavior(value.onError, "ERROR"),
        ])})`;
      }),
    precedence: precedence.primary,
    ...refusalOf(w.jsonExists),
  };

  const JsonValueCall: ExpressionMember<JsonValueCall, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const open = yield* opened(w.jsonValue, cursor);
        const head = yield* queryHead(open.next);
        const returning = yield* returningClause(head.next);
        const found = yield* behaviors(returning?.next ?? head.next, true);
        return yield* finish(
          {
            _tag: "JsonValueCall" as const,
            context: head.context,
            ...(found.onEmpty === undefined ? {} : { onEmpty: found.onEmpty }),
            ...(found.onError === undefined ? {} : { onError: found.onError }),
            ...(head.passing === undefined ? {} : { passing: head.passing }),
            path: head.path,
            ...(returning === undefined ? {} : { returning: returning.value }),
          },
          "JsonValueCall",
          cursor,
          found.next,
          written([...head.nodes, ...found.nodes], [returning]),
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        return `JSON_VALUE(${joined([
          yield* encodeHead(value),
          yield* encodePassing(value.passing),
          yield* encodeReturning(value.returning),
          yield* encodeBehavior(value.onEmpty, "EMPTY"),
          yield* encodeBehavior(value.onError, "ERROR"),
        ])})`;
      }),
    precedence: precedence.primary,
    ...refusalOf(w.jsonValue),
  };

  const JsonQueryCall: ExpressionMember<JsonQueryCall, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const open = yield* opened(w.jsonQuery, cursor);
        const head = yield* queryHead(open.next);
        const returning = yield* returningClause(head.next);
        const wrapper = yield* wrapperClause(returning?.next ?? head.next);
        const quotes = yield* quotesClause(wrapper?.next ?? returning?.next ?? head.next);
        const found = yield* behaviors(
          quotes?.next ?? wrapper?.next ?? returning?.next ?? head.next,
          true,
        );
        return yield* finish(
          {
            _tag: "JsonQueryCall" as const,
            context: head.context,
            ...(found.onEmpty === undefined ? {} : { onEmpty: found.onEmpty }),
            ...(found.onError === undefined ? {} : { onError: found.onError }),
            ...(head.passing === undefined ? {} : { passing: head.passing }),
            path: head.path,
            ...(quotes === undefined ? {} : { quotes: quotes.value }),
            ...(returning === undefined ? {} : { returning: returning.value }),
            ...(wrapper === undefined ? {} : { wrapper: wrapper.value }),
          },
          "JsonQueryCall",
          cursor,
          found.next,
          written([...head.nodes, ...found.nodes], [returning]),
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        if (value.wrapper !== undefined && !jsonWrappers.includes(value.wrapper)) {
          return yield* encodeError(`Unknown JSON wrapper: ${String(value.wrapper)}`);
        }
        if (value.quotes !== undefined && value.quotes !== "KEEP" && value.quotes !== "OMIT") {
          return yield* encodeError(`Unknown JSON quotes: ${String(value.quotes)}`);
        }
        return `JSON_QUERY(${joined([
          yield* encodeHead(value),
          yield* encodePassing(value.passing),
          yield* encodeReturning(value.returning),
          value.wrapper === undefined ? "" : `${value.wrapper} WRAPPER`,
          value.quotes === undefined ? "" : `${value.quotes} QUOTES`,
          yield* encodeBehavior(value.onEmpty, "EMPTY"),
          yield* encodeBehavior(value.onError, "ERROR"),
        ])})`;
      }),
    precedence: precedence.primary,
    ...refusalOf(w.jsonQuery),
  };

  return {
    IsJsonExpression,
    JsonArrayAggCall,
    JsonArrayCall,
    JsonArraySubquery,
    JsonExistsCall,
    JsonObjectAggCall,
    JsonObjectCall,
    JsonParseCall,
    JsonQueryCall,
    JsonScalarCall,
    JsonSerializeCall,
    JsonValueCall,
  };
};
