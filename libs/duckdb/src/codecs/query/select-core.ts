import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec, Cursor, ParseError } from "@uncutsql/codec";

import { finish, need, nonEmpty, peek, phrase, reader, take } from "../create-table/clauses.ts";
import type { DdlSyntax, Reader, RejectedForm } from "../create-table/clauses.ts";
import { encodeError } from "../expression/members.ts";
import type { Expression } from "../expression/types.ts";
import { keyword } from "../lexical.ts";
import { queryMessages } from "./types.ts";
import type { FromItem, ResultColumn, SelectCore } from "./types.ts";

/** The codecs a SELECT core is built from. */
export interface SelectCoreRules {
  readonly expression: Codec<Expression>;
  readonly from: Codec<FromItem>;
  readonly resultColumn: Codec<ResultColumn>;
  readonly syntax: DdlSyntax;
}

/** The words that may follow a query or a core: with one of them next, FROM is missing. */
const clauseWords = [
  "WHERE",
  "GROUP",
  "HAVING",
  "WINDOW",
  "QUALIFY",
  "ORDER",
  "LIMIT",
  "OFFSET",
  "UNION",
  "INTERSECT",
  "EXCEPT",
];

/** Whether the token at `cursor` ends a statement or a parenthesized list. */
const atEnd = (cursor: Cursor): boolean =>
  cursor.offset >= cursor.source.length ||
  cursor.source[cursor.offset] === ";" ||
  cursor.source[cursor.offset] === ")";

/**
 * Builds `SELECT [ALL | DISTINCT] column [, …] FROM item [WHERE expr] [GROUP BY expr [, …]]
 * [HAVING expr]`. A text that does not start with SELECT fails uncommitted. `DISTINCT ON`, a
 * SELECT without FROM, `GROUP BY ALL`, `WINDOW` and `QUALIFY` are committed errors.
 */
export const selectCoreRule = ({
  expression,
  from,
  resultColumn,
  syntax: { comma, rejectAt, rejectForms, tokenStart },
}: SelectCoreRules): Codec<SelectCore> => {
  const words = {
    all: keyword("ALL"),
    distinct: keyword("DISTINCT"),
    from: keyword("FROM"),
    groupBy: phrase("GROUP BY"),
    having: keyword("HAVING"),
    on: keyword("ON"),
    select: keyword("SELECT"),
    where: keyword("WHERE"),
  };
  const clauses = clauseWords.map(keyword);
  const rejectedGroupings: readonly RejectedForm[] = [[words.all, queryMessages.groupByAll]];
  /** Clauses after a core, outside the subset. */
  const rejectedClauses: readonly RejectedForm[] = [
    [keyword("WINDOW"), queryMessages.window],
    [keyword("QUALIFY"), queryMessages.qualify],
  ];

  /** The committed error where FROM is missing. */
  const missingFrom = (state: Reader): Effect.Effect<never, ParseError> =>
    Effect.gen(function* () {
      const at = yield* tokenStart(state.cursor);
      let ends = atEnd(at);
      for (const clause of clauses) {
        ends ||= yield* peek(state, clause);
      }
      return yield* rejectAt(state.cursor, ends ? queryMessages.noFrom : "FROM");
    });

  const expressions = (state: Reader): Effect.Effect<Expression[], ParseError> =>
    Effect.gen(function* () {
      const items: Expression[] = [];
      do {
        items.push(yield* need(state, expression));
      } while ((yield* take(state, comma)) !== undefined);
      return items;
    });

  return located(
    "SelectCore",
    make<SelectCore>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.select)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "SELECT"));
          }
          const distinct = (yield* take(state, words.distinct)) !== undefined;
          if (distinct) {
            yield* rejectForms(state, [[words.on, queryMessages.distinctOn]]);
          } else {
            yield* take(state, words.all);
          }
          const columns: ResultColumn[] = [];
          do {
            columns.push(yield* need(state, resultColumn));
          } while ((yield* take(state, comma)) !== undefined);
          if ((yield* take(state, words.from)) === undefined) {
            return yield* missingFrom(state);
          }
          const source = yield* need(state, from);
          const where =
            (yield* take(state, words.where)) === undefined
              ? undefined
              : yield* need(state, expression);
          let groupBy: Expression[] | undefined;
          if ((yield* take(state, words.groupBy)) !== undefined) {
            yield* rejectForms(state, rejectedGroupings);
            groupBy = yield* expressions(state);
          }
          const having =
            (yield* take(state, words.having)) === undefined
              ? undefined
              : yield* need(state, expression);
          yield* rejectForms(state, rejectedClauses);
          return finish(state, {
            _tag: "SelectCore" as const,
            columns,
            distinct,
            from: source,
            ...(groupBy === undefined ? {} : { groupBy }),
            ...(having === undefined ? {} : { having }),
            ...(where === undefined ? {} : { where }),
          });
        }),
      encode: (core) =>
        Effect.gen(function* () {
          if (typeof core !== "object" || core === null || core._tag !== "SelectCore") {
            return yield* encodeError("Expected a SELECT core");
          }
          if (core.from === undefined) {
            return yield* encodeError(queryMessages.noFrom);
          }
          const columns: string[] = [];
          for (const column of yield* nonEmpty<ResultColumn>(core.columns, "result column")) {
            columns.push(yield* resultColumn.encode(column));
          }
          const parts = [
            `SELECT${core.distinct === true ? " DISTINCT" : ""} ${columns.join(", ")}`,
            `FROM ${yield* from.encode(core.from)}`,
          ];
          if (core.where !== undefined) {
            parts.push(`WHERE ${yield* expression.encode(core.where)}`);
          }
          if (core.groupBy !== undefined) {
            const items: string[] = [];
            for (const item of yield* nonEmpty<Expression>(core.groupBy, "GROUP BY expression")) {
              items.push(yield* expression.encode(item));
            }
            parts.push(`GROUP BY ${items.join(", ")}`);
          }
          if (core.having !== undefined) {
            parts.push(`HAVING ${yield* expression.encode(core.having)}`);
          }
          return parts.join(" ");
        }),
    }),
  );
};
