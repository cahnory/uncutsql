import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { finish, need, nonEmpty, outOfScope, reader, take } from "../create-table/clauses.ts";
import type { RejectedForm } from "../create-table/clauses.ts";
import { encodeError } from "../expression/members.ts";
import type { Expression } from "../expression/types.ts";
import type { MysqlNames } from "../lexical.ts";
import type { MysqlSyntax } from "../syntax.ts";
import { queryBodyRule } from "./compound.ts";
import { fromItemRule, tableReferenceRule } from "./from.ts";
import { orderTermRule, rowCountRule } from "./order-limit.ts";
import { resultColumnRule } from "./result-columns.ts";
import { selectCoreRule } from "./select-core.ts";
import type { OrderTerm, Query } from "./types.ts";

/** What the query is built from: the grammar's expression, names and syntax. */
export interface QueryRules {
  /** The full expression. It never reads a query: the subset has no subquery. */
  readonly expression: Codec<Expression>;
  readonly names: MysqlNames;
  readonly syntax: MysqlSyntax;
}

/**
 * Builds the query of ADR 0009 Decision 4: a body of SELECT cores and set operators, then
 * `[ORDER BY term [, …]] [LIMIT n [OFFSET m]]`. `LIMIT m, n` reads as `LIMIT n OFFSET m`, which
 * is how it is written. Every sub-rule is built once here, over the expression passed in;
 * reading and writing build nothing.
 */
export const queryRule = ({ expression, names, syntax }: QueryRules): Codec<Query> => {
  const { comma, keyword, phrase, rejectForms } = syntax;
  const words = {
    limit: keyword("LIMIT"),
    offset: keyword("OFFSET"),
    orderBy: phrase("ORDER BY"),
  };
  /** Clauses after a query, outside the subset. */
  const rejectedTails: readonly RejectedForm[] = [
    outOfScope(keyword("INTO"), "SELECT … INTO"),
    outOfScope(keyword("FOR"), "a locking clause"),
    outOfScope(keyword("LOCK"), "a locking clause"),
  ];
  const resultColumn = resultColumnRule({ expression, names, syntax });
  const from = fromItemRule({ expression, names, syntax }, tableReferenceRule(names, syntax));
  const body = queryBodyRule(selectCoreRule({ expression, from, resultColumn, syntax }), syntax);
  const orderTerm = orderTermRule(expression, syntax);
  const rowCount = rowCountRule(syntax);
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
            orderBy = [];
            do {
              orderBy.push(yield* need(state, orderTerm));
            } while ((yield* take(state, comma)) !== undefined);
          }
          let limit: string | undefined;
          let offset: string | undefined;
          if ((yield* take(state, words.limit)) !== undefined) {
            limit = yield* need(state, rowCount);
            if ((yield* take(state, comma)) !== undefined) {
              offset = limit;
              limit = yield* need(state, rowCount);
            } else if ((yield* take(state, words.offset)) !== undefined) {
              offset = yield* need(state, rowCount);
            }
          }
          yield* rejectForms(state, rejectedTails);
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
            for (const term of yield* nonEmpty(query.orderBy, "ORDER BY term")) {
              terms.push(yield* orderTerm.encode(term));
            }
            parts.push(`ORDER BY ${terms.join(", ")}`);
          }
          if (query.offset !== undefined && query.limit === undefined) {
            return yield* encodeError("OFFSET is not supported without LIMIT");
          }
          if (query.limit !== undefined) {
            parts.push(`LIMIT ${yield* rowCount.encode(query.limit)}`);
          }
          if (query.offset !== undefined) {
            parts.push(`OFFSET ${yield* rowCount.encode(query.offset)}`);
          }
          return parts.join(" ");
        }),
    }),
  );
};
