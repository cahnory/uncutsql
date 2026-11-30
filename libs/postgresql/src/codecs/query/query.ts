import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import type { PostgresLexicon } from "../../lexer/lexicon.ts";
import {
  comma,
  finish,
  need,
  nonEmpty,
  phrase,
  reader,
  rejectForms,
  take,
} from "../create-table/clauses.ts";
import { encodeError, rejectAt } from "../expression/members.ts";
import type { Expression } from "../expression/types.ts";
import { keyword } from "../lexical.ts";
import type { PostgresNames } from "../lexical.ts";
import { queryBodyRule } from "./compound.ts";
import { fromItemRule, tableReferenceRule } from "./from.ts";
import { orderTermRule, rowCount } from "./order-limit.ts";
import { bareLabelRule, resultColumnRule } from "./result-columns.ts";
import { selectCoreRule } from "./select-core.ts";
import type { OrderTerm, Query } from "./types.ts";

/** What the query is built from: the grammar's expression, names and key words. */
export interface QueryRules {
  /** The full expression. It never reads a query: the subset has no subquery. */
  readonly expression: Codec<Expression>;
  /** The assembly's key words, for the bare labels of result columns. */
  readonly lexicon: PostgresLexicon;
  readonly names: PostgresNames;
}

const words = {
  limit: keyword("LIMIT"),
  offset: keyword("OFFSET"),
  orderBy: phrase("ORDER BY"),
};

/** Clauses after a query, outside the subset. */
const rejectedTails: readonly (readonly [Codec<void>, string])[] = [
  [keyword("FETCH"), "FETCH FIRST"],
  [keyword("FOR"), "a locking clause"],
];

/**
 * Builds the query of ADR 0003 Decision 4: a body of SELECT cores and set operators, then
 * `[ORDER BY term [, …]]` and `LIMIT n` / `OFFSET n` in either order, each at most once. Every
 * sub-rule is built once here, over the expression passed in; reading and writing build nothing.
 */
export const queryRule = ({ expression, lexicon, names }: QueryRules): Codec<Query> => {
  const resultColumn = resultColumnRule({ bareLabel: bareLabelRule(lexicon), expression, names });
  const from = fromItemRule({ expression, names }, tableReferenceRule(names));
  const body = queryBodyRule(selectCoreRule({ expression, from, resultColumn }));
  const orderTerm = orderTermRule(expression);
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
          while (true) {
            const start = state.cursor;
            if ((yield* take(state, words.limit)) !== undefined) {
              if (limit !== undefined) {
                return yield* rejectAt(start, "a single LIMIT clause");
              }
              limit = yield* need(state, rowCount);
            } else if ((yield* take(state, words.offset)) !== undefined) {
              if (offset !== undefined) {
                return yield* rejectAt(start, "a single OFFSET clause");
              }
              offset = yield* need(state, rowCount);
            } else {
              break;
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
