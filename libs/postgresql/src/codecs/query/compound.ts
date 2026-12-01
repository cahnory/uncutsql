import { Effect } from "effect";

import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

import {
  closeParen,
  comma,
  need,
  nonEmpty,
  openParen,
  phrase,
  rejectForms,
  take,
} from "../create-table/clauses.ts";
import type { Reader } from "../create-table/clauses.ts";
import { encodeError, rejectAt } from "../expression/members.ts";
import { keyword } from "../lexical.ts";
import { rowCount } from "./order-limit.ts";
import type { OrderTerm, Query, QueryOperand, SelectCore, SetOperator } from "./types.ts";

const words = {
  all: keyword("ALL"),
  limit: keyword("LIMIT"),
  offset: keyword("OFFSET"),
  orderBy: phrase("ORDER BY"),
};

/** Query starts outside the subset, rejected wherever a core can start. */
const rejectedOperands: readonly (readonly [Codec<void>, string])[] = [
  [keyword("WITH"), "WITH"],
  [keyword("VALUES"), "VALUES"],
  [keyword("TABLE"), "TABLE"],
];

/** Clauses after a query, outside the subset. */
const rejectedTails: readonly (readonly [Codec<void>, string])[] = [
  [keyword("FETCH"), "FETCH FIRST"],
  [keyword("FOR"), "a locking clause"],
];

/** The operators of each level, loosest first. INTERSECT binds tighter than UNION and EXCEPT. */
const levels: readonly (readonly (readonly [Codec<void>, SetOperator])[])[] = [
  [
    [keyword("UNION"), "UNION"],
    [keyword("EXCEPT"), "EXCEPT"],
  ],
  [[keyword("INTERSECT"), "INTERSECT"]],
];

/** The level of an operator in `levels`. */
const levelOf = (operator: SetOperator): number => (operator === "INTERSECT" ? 1 : 0);

const isOperator = (value: unknown): value is SetOperator =>
  value === "UNION" || value === "INTERSECT" || value === "EXCEPT";

/** The clauses after a query body. */
type Clauses = Pick<Query, "limit" | "offset" | "orderBy">;

const hasClauses = (query: Query): boolean =>
  query.orderBy !== undefined || query.limit !== undefined || query.offset !== undefined;

/** Reading and writing a whole query, built by `querySyntax`. */
export interface QuerySyntax {
  /** A query at the reader; `undefined` when nothing of a query starts and `required` is false. */
  readonly decode: (
    state: Reader,
    required: boolean,
  ) => Effect.Effect<Query | undefined, ParseError>;
  readonly encode: (query: Query) => Effect.Effect<string, EncodeError>;
}

/**
 * Builds the query syntax of ADR 0003 Decision 4: SELECT cores joined by
 * `UNION | INTERSECT | EXCEPT [ALL]`, with PostgreSQL's precedence (INTERSECT tighter) and left
 * associativity, then `[ORDER BY term [, …]]` and `LIMIT n` / `OFFSET n` in either order.
 *
 * An operand may be a parenthesized query, nested to any depth. Parentheses that hold only a body
 * keep no node: `(SELECT …)` is its core and `(a UNION b)` its compound. A parenthesized query with
 * its own clauses is a `Query` operand. When the whole query is one parenthesized operand, its
 * clauses and the outer ones form a single query, as in PostgreSQL: each clause at most once. The
 * query starts `WITH`, `VALUES` and `TABLE` are committed errors.
 */
export const querySyntax = (core: Codec<SelectCore>, orderTerm: Codec<OrderTerm>): QuerySyntax => {
  /** The clauses at the reader, added to `inner`'s; a clause given twice is a committed error. */
  const decodeClauses = (state: Reader, inner: Clauses): Effect.Effect<Clauses, ParseError> =>
    Effect.gen(function* () {
      let { limit, offset, orderBy } = inner;
      const start = state.cursor;
      if ((yield* take(state, words.orderBy)) !== undefined) {
        if (orderBy !== undefined) {
          return yield* rejectAt(start, "a single ORDER BY clause");
        }
        const terms: OrderTerm[] = [];
        do {
          terms.push(yield* need(state, orderTerm));
        } while ((yield* take(state, comma)) !== undefined);
        orderBy = terms;
      }
      while (true) {
        const at = state.cursor;
        if ((yield* take(state, words.limit)) !== undefined) {
          if (limit !== undefined) {
            return yield* rejectAt(at, "a single LIMIT clause");
          }
          limit = yield* need(state, rowCount);
        } else if ((yield* take(state, words.offset)) !== undefined) {
          if (offset !== undefined) {
            return yield* rejectAt(at, "a single OFFSET clause");
          }
          offset = yield* need(state, rowCount);
        } else {
          break;
        }
      }
      yield* rejectForms(state, rejectedTails);
      return {
        ...(limit === undefined ? {} : { limit }),
        ...(offset === undefined ? {} : { offset }),
        ...(orderBy === undefined ? {} : { orderBy }),
      };
    });

  /** One core or parenthesized query; `first` says whether a missing core fails uncommitted. */
  const decodeOperand = (
    state: Reader,
    first: boolean,
  ): Effect.Effect<QueryOperand | undefined, ParseError> =>
    Effect.gen(function* () {
      yield* rejectForms(state, rejectedOperands);
      if ((yield* take(state, openParen)) !== undefined) {
        const inner = (yield* decodeQuery(state, true)) as Query;
        yield* need(state, closeParen);
        return hasClauses(inner) ? inner : inner.body;
      }
      return first ? (yield* take(state, core))?.value : yield* need(state, core);
    });

  const decodeLevel = (
    state: Reader,
    level: number,
    first: boolean,
  ): Effect.Effect<QueryOperand | undefined, ParseError> =>
    Effect.gen(function* () {
      const operators = levels[level];
      if (operators === undefined) {
        return yield* decodeOperand(state, first);
      }
      let left = yield* decodeLevel(state, level + 1, first);
      if (left === undefined) {
        return undefined;
      }
      while (true) {
        let operator: SetOperator | undefined;
        for (const [codec, value] of operators) {
          if ((yield* take(state, codec)) !== undefined) {
            operator = value;
            break;
          }
        }
        if (operator === undefined) {
          return left;
        }
        const isAll = (yield* take(state, words.all)) !== undefined;
        const right = yield* decodeLevel(state, level + 1, false);
        if (right === undefined) {
          return yield* rejectAt(state.cursor, "SELECT");
        }
        left = { _tag: "CompoundSelect", all: isAll, left, operator, right };
      }
    });

  const decodeQuery = (
    state: Reader,
    required: boolean,
  ): Effect.Effect<Query | undefined, ParseError> =>
    Effect.gen(function* () {
      const body = yield* decodeLevel(state, 0, !required);
      if (body === undefined) {
        return undefined;
      }
      // A whole query in parentheses: its clauses and the outer ones form one query.
      const inner = body._tag === "Query" ? body : undefined;
      const clauses = yield* decodeClauses(state, inner ?? {});
      return {
        _tag: "Query" as const,
        body: inner?.body ?? (body as Query["body"]),
        ...clauses,
      };
    });

  /** Writes `operand` at `level`, in parentheses when it binds looser than its position. */
  const encodeAt = (operand: QueryOperand, level: number): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      if (typeof operand !== "object" || operand === null) {
        return yield* encodeError("A query body must be an object");
      }
      if (operand._tag === "Query") {
        return hasClauses(operand)
          ? `(${yield* encodeQuery(operand)})`
          : yield* encodeAt(operand.body, level);
      }
      if (operand._tag !== "CompoundSelect") {
        return yield* core.encode(operand);
      }
      if (!isOperator(operand.operator)) {
        return yield* encodeError(`Unknown set operator ${String(operand.operator)}`);
      }
      const own = levelOf(operand.operator);
      // Left associative: the left operand stays at this level, the right one must bind tighter.
      const left = yield* encodeAt(operand.left, own);
      const right = yield* encodeAt(operand.right, own + 1);
      const text = `${left} ${operand.operator}${operand.all === true ? " ALL" : ""} ${right}`;
      return own < level ? `(${text})` : text;
    });

  const encodeQuery = (query: Query): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      if (typeof query !== "object" || query === null || query._tag !== "Query") {
        return yield* encodeError("Expected a query");
      }
      const parts = [yield* encodeAt(query.body, 0)];
      if (query.orderBy !== undefined) {
        const terms: string[] = [];
        for (const term of yield* nonEmpty(query.orderBy, "ORDER BY term")) {
          terms.push(yield* orderTerm.encode(term));
        }
        parts.push(`ORDER BY ${terms.join(", ")}`);
      }
      if (query.limit !== undefined) {
        parts.push(`LIMIT ${yield* rowCount.encode(query.limit)}`);
      }
      if (query.offset !== undefined) {
        parts.push(`OFFSET ${yield* rowCount.encode(query.offset)}`);
      }
      return parts.join(" ");
    });

  return { decode: decodeQuery, encode: encodeQuery };
};
