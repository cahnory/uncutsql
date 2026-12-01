import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { isOperatorCharacter } from "../../lexer/operators.ts";
import { finish, need, nonEmpty, phrase, reader, take } from "../create-table/clauses.ts";
import type { DdlSyntax, Reader } from "../create-table/clauses.ts";
import { encodeError } from "../expression/members.ts";
import type { Expression } from "../expression/types.ts";
import { keyword, numberValue } from "../lexical.ts";
import type { DuckdbNames } from "../lexical.ts";
import { queryBodyRule } from "./compound.ts";
import { fromItemRule, tableReferenceRule } from "./from.ts";
import { resultColumnRule } from "./result-columns.ts";
import { selectCoreRule } from "./select-core.ts";
import { queryMessages } from "./types.ts";
import type { OrderTerm, Query } from "./types.ts";

/** What the query is built from: the grammar's expression, names and syntax. */
export interface QueryRules {
  /**
   * The full expression. It never reads a query: its subquery members stay a rejecting record,
   * and a later task ties a query knot there.
   */
  readonly expression: Codec<Expression>;
  readonly names: DuckdbNames;
  readonly syntax: DdlSyntax;
}

/** Builds one ORDER BY term: `expr [ASC | DESC] [NULLS FIRST | NULLS LAST]`. */
export const orderTermRule = (
  expression: Codec<Expression>,
  { rejectAt }: DdlSyntax,
): Codec<OrderTerm> => {
  const words = {
    asc: keyword("ASC"),
    desc: keyword("DESC"),
    first: keyword("FIRST"),
    last: keyword("LAST"),
    nulls: keyword("NULLS"),
  };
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
          const order =
            (yield* take(state, words.asc)) !== undefined
              ? "ASC"
              : (yield* take(state, words.desc)) !== undefined
                ? "DESC"
                : undefined;
          let nulls: "FIRST" | "LAST" | undefined;
          if ((yield* take(state, words.nulls)) !== undefined) {
            nulls =
              (yield* take(state, words.first)) !== undefined
                ? "FIRST"
                : (yield* take(state, words.last)) !== undefined
                  ? "LAST"
                  : yield* rejectAt(state.cursor, "FIRST or LAST after NULLS");
          }
          return finish(state, {
            expression: value.value,
            ...(nulls === undefined ? {} : { nulls }),
            ...(order === undefined ? {} : { order }),
          });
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
            parts.push(term.order);
          }
          if (term.nulls !== undefined) {
            if (term.nulls !== "FIRST" && term.nulls !== "LAST") {
              return yield* encodeError(`Unknown NULLS order ${String(term.nulls)}`);
            }
            parts.push(`NULLS ${term.nulls}`);
          }
          return parts.join(" ");
        }),
    }),
  );
};

const isRowCount = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9]+$/.test(value);

/**
 * Builds the query of ADR 0013 Decision 4: a body of SELECT cores and set operators, then
 * `[ORDER BY term [, …]] [LIMIT n [OFFSET m]]`, where `n` and `m` are unsigned integers kept as
 * their source text. `ORDER BY ALL`, `OFFSET` without `LIMIT`, and `LIMIT ALL`, percentages,
 * decimals and expressions are committed errors. Every sub-rule is built once here, over the
 * expression passed in; reading and writing build nothing.
 */
export const queryRule = ({ expression, names, syntax }: QueryRules): Codec<Query> => {
  const { comma, rejectAt, rejectForms, tokenStart } = syntax;
  const words = {
    all: keyword("ALL"),
    limit: keyword("LIMIT"),
    offset: keyword("OFFSET"),
    orderBy: phrase("ORDER BY"),
  };
  const resultColumn = resultColumnRule({ expression, names, syntax });
  const from = fromItemRule({ expression, names, syntax }, tableReferenceRule(names, syntax));
  const body = queryBodyRule(selectCoreRule({ expression, from, resultColumn, syntax }), syntax);
  const orderTerm = orderTermRule(expression, syntax);

  /** An unsigned integer that no operator continues. */
  const rowCount = (state: Reader) =>
    Effect.gen(function* () {
      const start = state.cursor;
      const digits = yield* take(state, numberValue);
      if (digits === undefined || !isRowCount(digits.value)) {
        return yield* rejectAt(start, queryMessages.rowCount);
      }
      const next = yield* tokenStart(state.cursor);
      if (isOperatorCharacter(next.source[next.offset] ?? "")) {
        return yield* rejectAt(next, queryMessages.rowCount);
      }
      return digits.value;
    });

  return located(
    "Query",
    make<Query>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          const found = yield* take(state, body);
          if (found === undefined) {
            return yield* Effect.fail(parseError(cursor, "SELECT"));
          }
          let orderBy: OrderTerm[] | undefined;
          if ((yield* take(state, words.orderBy)) !== undefined) {
            yield* rejectForms(state, [[words.all, queryMessages.orderByAll]]);
            orderBy = [];
            do {
              orderBy.push(yield* need(state, orderTerm));
            } while ((yield* take(state, comma)) !== undefined);
          }
          yield* rejectForms(state, [[words.offset, queryMessages.offsetWithoutLimit]]);
          let limit: string | undefined;
          let offset: string | undefined;
          if ((yield* take(state, words.limit)) !== undefined) {
            limit = yield* rowCount(state);
            if ((yield* take(state, words.offset)) !== undefined) {
              offset = yield* rowCount(state);
            }
          }
          return finish(state, {
            _tag: "Query" as const,
            body: found.value,
            ...(limit === undefined ? {} : { limit }),
            ...(offset === undefined ? {} : { offset }),
            ...(orderBy === undefined ? {} : { orderBy }),
          });
        }),
      encode: (query) =>
        Effect.gen(function* () {
          if (typeof query !== "object" || query === null || query._tag !== "Query") {
            return yield* encodeError("Expected a query");
          }
          const parts = [yield* body.encode(query.body)];
          if (query.orderBy !== undefined) {
            const terms: string[] = [];
            for (const term of yield* nonEmpty<OrderTerm>(query.orderBy, "ORDER BY term")) {
              terms.push(yield* orderTerm.encode(term));
            }
            parts.push(`ORDER BY ${terms.join(", ")}`);
          }
          if (query.offset !== undefined && query.limit === undefined) {
            return yield* encodeError(queryMessages.offsetWithoutLimit);
          }
          for (const [word, value] of [
            ["LIMIT", query.limit],
            ["OFFSET", query.offset],
          ] as const) {
            if (value !== undefined) {
              if (!isRowCount(value)) {
                return yield* encodeError(`${String(value)} is not an unsigned integer`);
              }
              parts.push(`${word} ${value}`);
            }
          }
          return parts.join(" ");
        }),
    }),
  );
};
