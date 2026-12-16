// `ORDER BY` terms, and `LIMIT`, `OFFSET` and `FETCH` (ADR 0054 Decision 3).
import { Effect } from "effect";

import { encodeError, located, make } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

import {
  closeParen,
  dot,
  finish,
  need,
  openParen,
  peek,
  phrase,
  reader,
  take,
} from "../create-table/clauses.ts";
import type { Reader } from "../create-table/clauses.ts";
import { rejectAt } from "../expression/members.ts";
import type { Expression } from "../expression/types.ts";
import { anyOperator, keyword } from "../lexical.ts";
import type { PostgresNames } from "../lexical.ts";
import type { OrderTerm, Query, SortOperator } from "./types.ts";

const words = {
  all: keyword("ALL"),
  asc: keyword("ASC"),
  desc: keyword("DESC"),
  fetch: keyword("FETCH"),
  first: keyword("FIRST"),
  limit: keyword("LIMIT"),
  next: keyword("NEXT"),
  nullsFirst: phrase("NULLS FIRST"),
  nullsLast: phrase("NULLS LAST"),
  offset: keyword("OFFSET"),
  operator: keyword("OPERATOR"),
  row: keyword("ROW"),
  rows: keyword("ROWS"),
  using: keyword("USING"),
};

/** What ends a `FETCH`, with whether it keeps ties. */
const fetchTails: readonly (readonly [Codec<void>, boolean])[] = [
  [phrase("ROWS ONLY"), false],
  [phrase("ROW ONLY"), false],
  [phrase("ROWS WITH TIES"), true],
  [phrase("ROW WITH TIES"), true],
];

/** The operator after `USING`: bare, or `OPERATOR([schema.]operator)`. */
export const sortOperatorRule = (
  names: PostgresNames,
): {
  readonly decode: (state: Reader) => Effect.Effect<SortOperator, ParseError>;
  readonly encode: (value: SortOperator) => Effect.Effect<string, EncodeError>;
} => ({
  decode: (state) =>
    Effect.gen(function* () {
      if ((yield* take(state, words.operator)) === undefined) {
        return { operator: yield* need(state, anyOperator) };
      }
      yield* need(state, openParen);
      let schema: string | undefined;
      let operator = (yield* take(state, anyOperator))?.value;
      if (operator === undefined) {
        schema = yield* need(state, names.columnId);
        yield* need(state, dot);
        operator = yield* need(state, anyOperator);
      }
      yield* need(state, closeParen);
      return { operator, ...(schema === undefined ? {} : { schema }) };
    }),
  encode: ({ operator, schema }) =>
    Effect.gen(function* () {
      const text = yield* anyOperator.encode(operator);
      return schema === undefined
        ? text
        : `OPERATOR(${yield* names.columnId.encode(schema)}.${text})`;
    }),
});

/** Builds one ORDER BY term: `expr [ASC | DESC | USING operator] [NULLS FIRST | LAST]`. */
export const orderTermRule = (
  expression: Codec<Expression>,
  names: PostgresNames,
): Codec<OrderTerm> => {
  const sortOperator = sortOperatorRule(names);
  return located(
    "OrderTerm",
    make<OrderTerm>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          const value = yield* take(state, expression);
          if (value === undefined) {
            return yield* rejectAt(cursor, "an ORDER BY expression");
          }
          const using =
            (yield* take(state, words.using)) === undefined
              ? undefined
              : yield* sortOperator.decode(state);
          const order =
            using !== undefined
              ? undefined
              : (yield* take(state, words.asc)) !== undefined
                ? "ASC"
                : (yield* take(state, words.desc)) !== undefined
                  ? "DESC"
                  : undefined;
          const nulls =
            (yield* take(state, words.nullsFirst)) !== undefined
              ? "FIRST"
              : (yield* take(state, words.nullsLast)) !== undefined
                ? "LAST"
                : undefined;
          return finish(state, {
            expression: value.value,
            ...(nulls === undefined ? {} : { nulls }),
            ...(order === undefined ? {} : { order }),
            ...(using === undefined ? {} : { using }),
          } as OrderTerm);
        }),
      encode: (term) =>
        Effect.gen(function* () {
          if (typeof term !== "object" || term === null || typeof term.expression !== "object") {
            return yield* encodeError("An ORDER BY term needs an expression");
          }
          const parts = [yield* expression.encode(term.expression)];
          if (term.order !== undefined) {
            if (term.order !== "ASC" && term.order !== "DESC") {
              return yield* encodeError(`Unknown ORDER BY order ${String(term.order)}`);
            }
            if (term.using !== undefined) {
              return yield* encodeError("An ORDER BY term has either an order or USING");
            }
            parts.push(term.order);
          }
          if (term.using !== undefined) {
            parts.push(`USING ${yield* sortOperator.encode(term.using)}`);
          }
          if (term.nulls !== undefined) {
            if (term.nulls !== "FIRST" && term.nulls !== "LAST") {
              return yield* encodeError(`Unknown ORDER BY nulls ${String(term.nulls)}`);
            }
            parts.push(`NULLS ${term.nulls}`);
          }
          return parts.join(" ");
        }),
    }),
  );
};

/** The `LIMIT`, `OFFSET` and `FETCH` of a query. */
export type Limits = Pick<Query, "limit" | "offset" | "withTies">;

/** What PostgreSQL's `FETCH` takes without parentheses (`c_expr`, or a signed number). */
const isPrimary = (node: Expression): boolean => {
  switch (node._tag) {
    case "ArrayExpression":
    case "ArraySubquery":
    case "BitStringLiteral":
    case "BooleanLiteral":
    case "CaseExpression":
    case "ColumnReference":
    case "ConditionalExpression":
    case "ExistsExpression":
    case "FunctionCall":
    case "NullLiteral":
    case "NumericLiteral":
    case "RowExpression":
    case "ScalarSubquery":
    case "SqlValueFunction":
    case "CollationFor":
    case "ExtractCall":
    case "GroupingCall":
    case "JsonArrayAggCall":
    case "JsonArrayCall":
    case "JsonArraySubquery":
    case "JsonExistsCall":
    case "JsonObjectAggCall":
    case "JsonObjectCall":
    case "JsonParseCall":
    case "JsonQueryCall":
    case "JsonScalarCall":
    case "JsonSerializeCall":
    case "JsonValueCall":
    case "OverlayCall":
    case "PositionCall":
    case "SubstringCall":
    case "TrimCall":
    case "XmlConcatCall":
    case "XmlElementCall":
    case "XmlExistsCall":
    case "XmlForestCall":
    case "XmlParseCall":
    case "XmlPiCall":
    case "XmlRootCall":
    case "XmlSerializeCall":
    case "StringLiteral":
    case "TypedLiteral":
      return true;
    case "CastExpression":
      return node.syntax === "CAST";
    case "UnaryExpression":
      return (
        node.explicit === undefined &&
        (node.operator === "+" || node.operator === "-") &&
        node.operand._tag === "NumericLiteral"
      );
    default:
      return false;
  }
};

/**
 * `LIMIT { expr | ALL }`, `OFFSET expr [ROW | ROWS]` and `FETCH … ONLY | WITH TIES`, in either
 * order. `FETCH … ONLY` is the limit, 1 without a count, as PostgreSQL deparses it.
 */
export const limitsRule = (
  expression: Codec<Expression>,
): {
  /** The clauses at the reader, added to `inner`'s; `read` says whether there was one. */
  readonly decode: (
    state: Reader,
    inner: Limits,
  ) => Effect.Effect<Limits & { readonly read: boolean }, ParseError>;
  readonly encode: (limits: Limits) => Effect.Effect<readonly string[], EncodeError>;
} => {
  const decodeFetch = (state: Reader) =>
    Effect.gen(function* () {
      if ((yield* take(state, words.first)) === undefined) {
        yield* need(state, words.next);
      }
      const tail = () =>
        Effect.gen(function* () {
          for (const [codec, ties] of fetchTails) {
            if ((yield* take(state, codec)) !== undefined) {
              return ties;
            }
          }
          return undefined;
        });
      let ties = yield* tail();
      let count: Expression = { _tag: "NumericLiteral", value: "1" };
      if (ties === undefined) {
        const at = state.cursor;
        const parenthesized = yield* peek(state, openParen);
        count = yield* need(state, expression);
        if (!parenthesized && !isPrimary(count)) {
          return yield* rejectAt(at, "a constant or a parenthesized expression");
        }
        ties = yield* tail();
        if (ties === undefined) {
          return yield* rejectAt(state.cursor, "ROW or ROWS, then ONLY or WITH TIES");
        }
      }
      return { count, ties };
    });
  return {
    decode: (state, inner) =>
      Effect.gen(function* () {
        let { limit, offset, withTies } = inner;
        let limited = limit !== undefined;
        let read = false;
        while (true) {
          const at = state.cursor;
          const fetch = (yield* take(state, words.fetch)) !== undefined;
          if (fetch || (yield* take(state, words.limit)) !== undefined) {
            if (limited) {
              return yield* rejectAt(at, "a single LIMIT clause");
            }
            limited = true;
            if (fetch) {
              const found = yield* decodeFetch(state);
              limit = found.count;
              withTies = found.ties ? true : undefined;
            } else if ((yield* take(state, words.all)) === undefined) {
              limit = yield* need(state, expression);
            }
          } else if ((yield* take(state, words.offset)) !== undefined) {
            if (offset !== undefined) {
              return yield* rejectAt(at, "a single OFFSET clause");
            }
            offset = yield* need(state, expression);
            if ((yield* take(state, words.rows)) === undefined) {
              yield* take(state, words.row);
            }
          } else {
            break;
          }
          read = true;
        }
        return {
          ...(limit === undefined ? {} : { limit }),
          ...(offset === undefined ? {} : { offset }),
          ...(withTies === undefined ? {} : { withTies }),
          read,
        };
      }),
    encode: ({ limit, offset, withTies }) =>
      Effect.gen(function* () {
        const parts: string[] = [];
        const count = limit === undefined ? undefined : yield* expression.encode(limit);
        if (withTies === true) {
          if (limit === undefined) {
            return yield* encodeError("WITH TIES needs a row count");
          }
          if (offset !== undefined) {
            parts.push(`OFFSET ${yield* expression.encode(offset)}`);
          }
          parts.push(`FETCH FIRST ${isPrimary(limit) ? count : `(${count})`} ROWS WITH TIES`);
          return parts;
        }
        if (count !== undefined) {
          parts.push(`LIMIT ${count}`);
        }
        if (offset !== undefined) {
          parts.push(`OFFSET ${yield* expression.encode(offset)}`);
        }
        return parts;
      }),
  };
};
