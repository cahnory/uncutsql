import { Effect } from "effect";

import { encodeError } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

import {
  closeParen,
  columnList,
  comma,
  need,
  nonEmpty,
  openParen,
  peek,
  phrase,
  rejectForms,
  take,
  unsupported,
} from "../create-table/clauses.ts";
import type { Reader } from "../create-table/clauses.ts";
import { rejectAt } from "../expression/members.ts";
import type { Expression } from "../expression/types.ts";
import { keyword } from "../lexical.ts";
import type { PostgresNames } from "../lexical.ts";
import { lockingClauseRule, tailError } from "./locking.ts";
import { limitsRule } from "./order-limit.ts";
import type { Limits } from "./order-limit.ts";
import type {
  CommonTableExpression,
  LockingClause,
  OrderTerm,
  Query,
  QueryOperand,
  SelectCore,
  SetOperator,
  TableBody,
  ValuesBody,
} from "./types.ts";

const words = {
  all: keyword("ALL"),
  as: keyword("AS"),
  distinct: keyword("DISTINCT"),
  for: keyword("FOR"),
  orderBy: phrase("ORDER BY"),
  recursive: keyword("RECURSIVE"),
  with: keyword("WITH"),
};

/** What a CTE may hold before its query, outside the subset. */
const rejectedCteOptions: readonly (readonly [Codec<void>, string])[] = [
  [phrase("NOT MATERIALIZED"), "NOT MATERIALIZED"],
  [keyword("MATERIALIZED"), "MATERIALIZED"],
];

/** CTE bodies that modify data, outside the subset. */
const rejectedCteBodies: readonly (readonly [Codec<void>, string])[] = [
  [keyword("INSERT"), "a data-modifying CTE (INSERT)"],
  [keyword("UPDATE"), "a data-modifying CTE (UPDATE)"],
  [keyword("DELETE"), "a data-modifying CTE (DELETE)"],
  [keyword("MERGE"), "a data-modifying CTE (MERGE)"],
];

/** Data statements after a `WITH`, outside the subset. */
const rejectedWithStatements: readonly (readonly [Codec<void>, string])[] = [
  [keyword("INSERT"), "WITH … INSERT"],
  [keyword("UPDATE"), "WITH … UPDATE"],
  [keyword("DELETE"), "WITH … DELETE"],
  [keyword("MERGE"), "WITH … MERGE"],
];

/** Clauses after a CTE's query, outside the subset. */
const rejectedCteTails: readonly (readonly [Codec<void>, string])[] = [
  [keyword("SEARCH"), "SEARCH"],
  [keyword("CYCLE"), "CYCLE"],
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
type Clauses = Limits & Pick<Query, "locking" | "orderBy">;

const hasClauses = (query: Query): boolean =>
  query.orderBy !== undefined ||
  query.limit !== undefined ||
  query.offset !== undefined ||
  query.locking !== undefined ||
  query.with !== undefined;

/**
 * The number of result columns of `query` when it is known without the catalog: the columns of
 * its leftmost SELECT core, unless one of them is `*` or `table.*`, or the length of its leftmost
 * `VALUES` rows. A `TABLE` body's count is not known.
 */
export const resultCount = (query: Query): number | undefined => {
  // Encoding meets asserted values: a malformed body is left to the query encoder.
  let body: QueryOperand | undefined = query.body;
  while (body?._tag === "CompoundSelect" || body?._tag === "Query") {
    body = body._tag === "Query" ? body.body : body.left;
  }
  if (body?._tag === "ValuesBody") {
    return body.rows?.[0]?.length;
  }
  return body?._tag !== "SelectCore" ||
    !Array.isArray(body.columns) ||
    body.columns.some((column) => column?._tag === "AllColumns")
    ? undefined
    : body.columns.length;
};

/** The codec of each body that is not a compound, by `_tag`. */
export interface QueryPrimaries {
  readonly SelectCore: Codec<SelectCore>;
  readonly TableBody: Codec<TableBody>;
  readonly ValuesBody: Codec<ValuesBody>;
}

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
 * Builds the query syntax of ADR 0003 Decision 4: SELECT cores, `VALUES` and `TABLE` joined by
 * `UNION | INTERSECT | EXCEPT [ALL | DISTINCT]`, with PostgreSQL's precedence (INTERSECT tighter) and left
 * associativity, then `[ORDER BY term [, …]]`, and the limit clauses and locking clauses, either
 * group first (see `limitsRule` and `lockingClauseRule`).
 *
 * An operand may be a parenthesized query, nested to any depth. Parentheses that hold only a body
 * keep no node: `(SELECT …)` is its core and `(a UNION b)` its compound. A parenthesized query with
 * its own clauses is a `Query` operand. When the whole query is one parenthesized operand, its
 * clauses and the outer ones form a single query, as in PostgreSQL: each clause at most once.
 */
export const querySyntax = (
  primaries: QueryPrimaries,
  { expression, orderTerm }: { expression: Codec<Expression>; orderTerm: Codec<OrderTerm> },
  names: PostgresNames,
): QuerySyntax => {
  const columns = columnList(names);
  const limits = limitsRule(expression);
  const lockingClause = lockingClauseRule(names);
  const core = primaries.SelectCore;

  /** The clauses at the reader, added to `inner`'s; a clause given twice is a committed error. */
  const decodeClauses = (state: Reader, inner: Clauses): Effect.Effect<Clauses, ParseError> =>
    Effect.gen(function* () {
      let { orderBy } = inner;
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
      // The locking clauses stand together, before or after the limit clauses.
      const before = yield* limits.decode(state, inner);
      const locking: LockingClause[] = [...(inner.locking ?? [])];
      const held = locking.length;
      while (yield* peek(state, words.for)) {
        locking.push(yield* need(state, lockingClause));
      }
      const { read, ...found } =
        !before.read && locking.length > held ? yield* limits.decode(state, before) : before;
      return {
        ...found,
        ...(locking.length === 0 ? {} : { locking }),
        ...(orderBy === undefined ? {} : { orderBy }),
      };
    });

  /** One primary or parenthesized query; `first` says whether a missing one fails uncommitted. */
  const decodeOperand = (
    state: Reader,
    first: boolean,
  ): Effect.Effect<QueryOperand | undefined, ParseError> =>
    Effect.gen(function* () {
      if ((yield* take(state, openParen)) !== undefined) {
        const inner = (yield* decodeQuery(state, true)) as Query;
        yield* need(state, closeParen);
        return hasClauses(inner) ? inner : inner.body;
      }
      const found =
        (yield* take(state, core)) ??
        (yield* take(state, primaries.ValuesBody)) ??
        (yield* take(state, primaries.TableBody));
      if (found !== undefined) {
        return found.value;
      }
      return first ? undefined : yield* need(state, core);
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
        if (!isAll) {
          yield* take(state, words.distinct);
        }
        const right = yield* decodeLevel(state, level + 1, false);
        if (right === undefined) {
          return yield* rejectAt(state.cursor, "SELECT");
        }
        left = { _tag: "CompoundSelect", all: isAll, left, operator, right };
      }
    });

  /** `WITH cte [, …]` at the reader; `undefined` when the query has no `WITH`. */
  const decodeWith = (
    state: Reader,
  ): Effect.Effect<readonly CommonTableExpression[] | undefined, ParseError> =>
    Effect.gen(function* () {
      if ((yield* take(state, words.with)) === undefined) {
        return undefined;
      }
      if (yield* peek(state, words.recursive)) {
        return yield* rejectAt(state.cursor, unsupported("WITH RECURSIVE"));
      }
      const found: CommonTableExpression[] = [];
      do {
        const start = state.cursor;
        const name = yield* need(state, names.columnId);
        if (found.some((item) => item.name === name)) {
          return yield* rejectAt(
            start,
            `a WITH query name other than ${name}, which is already used`,
          );
        }
        const columnsAt = state.cursor;
        const renamed = (yield* peek(state, openParen)) ? yield* need(state, columns) : undefined;
        yield* need(state, words.as);
        yield* rejectForms(state, rejectedCteOptions);
        yield* need(state, openParen);
        yield* rejectForms(state, rejectedCteBodies);
        const query = (yield* decodeQuery(state, true)) as Query;
        yield* need(state, closeParen);
        yield* rejectForms(state, rejectedCteTails);
        const count = resultCount(query);
        if (renamed !== undefined && count !== undefined && renamed.length > count) {
          return yield* rejectAt(
            columnsAt,
            `at most ${count} column name${count === 1 ? "" : "s"} for WITH query ${name} (the query has ${count} column${count === 1 ? "" : "s"})`,
          );
        }
        found.push({
          _tag: "CommonTableExpression",
          ...(renamed === undefined ? {} : { columns: renamed }),
          name,
          query,
        });
      } while ((yield* take(state, comma)) !== undefined);
      return found;
    });

  const decodeQuery = (
    state: Reader,
    required: boolean,
  ): Effect.Effect<Query | undefined, ParseError> =>
    Effect.gen(function* () {
      const start = state.cursor;
      const ctes = yield* decodeWith(state);
      if (ctes !== undefined) {
        yield* rejectForms(state, rejectedWithStatements);
      }
      const body = yield* decodeLevel(state, 0, ctes === undefined && !required);
      if (body === undefined) {
        return undefined;
      }
      // A whole query in parentheses: its clauses and the outer ones form one query.
      const inner = body._tag === "Query" ? body : undefined;
      if (ctes !== undefined && inner?.with !== undefined) {
        return yield* rejectAt(start, "a single WITH clause");
      }
      const clauses = yield* decodeClauses(state, inner ?? {});
      const withClause = ctes ?? inner?.with;
      const query = {
        _tag: "Query" as const,
        body: inner?.body ?? (body as Query["body"]),
        ...clauses,
        ...(withClause === undefined ? {} : { with: withClause }),
      };
      const error = tailError(query);
      return error === undefined ? query : yield* rejectAt(start, `a valid query (${error})`);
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
        switch (operand._tag) {
          case "TableBody":
            return yield* primaries.TableBody.encode(operand);
          case "ValuesBody":
            return yield* primaries.ValuesBody.encode(operand);
          default:
            return yield* core.encode(operand);
        }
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
      const parts: string[] = [];
      if (query.with !== undefined) {
        const items: string[] = [];
        const seen = new Set<string>();
        for (const item of yield* nonEmpty(query.with, "WITH query")) {
          if (typeof item !== "object" || item === null || item._tag !== "CommonTableExpression") {
            return yield* encodeError("Expected a common table expression");
          }
          if (seen.has(item.name)) {
            return yield* encodeError(`Duplicate WITH query name ${item.name}`);
          }
          seen.add(item.name);
          const renamed = item.columns === undefined ? "" : yield* columns.encode(item.columns);
          const count = resultCount(item.query);
          if (item.columns !== undefined && count !== undefined && item.columns.length > count) {
            return yield* encodeError(`WITH query ${item.name} has more column names than columns`);
          }
          items.push(
            `${yield* names.columnId.encode(item.name)}${renamed === "" ? "" : ` ${renamed}`} AS (${yield* encodeQuery(item.query)})`,
          );
        }
        parts.push(`WITH ${items.join(", ")}`);
      }
      parts.push(yield* encodeAt(query.body, 0));
      if (query.orderBy !== undefined) {
        const terms: string[] = [];
        for (const term of yield* nonEmpty(query.orderBy, "ORDER BY term")) {
          terms.push(yield* orderTerm.encode(term));
        }
        parts.push(`ORDER BY ${terms.join(", ")}`);
      }
      parts.push(...(yield* limits.encode(query)));
      if (query.locking !== undefined) {
        for (const clause of yield* nonEmpty(query.locking, "locking clause")) {
          parts.push(yield* lockingClause.encode(clause));
        }
      }
      const error = tailError(query);
      return error === undefined ? parts.join(" ") : yield* encodeError(error);
    });

  return { decode: decodeQuery, encode: encodeQuery };
};
